import { query } from '@anthropic-ai/claude-agent-sdk';
import { childEnv, resolveExecutable, run } from '../cli.js';
import { clip } from '../util.js';

const READ_TOOLS = ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch'];
// 화면에 사람이 없는 실행이므로 대화형 도구와 자체 예약·작업공간 도구는 끈다.
const NO_TOOLS = ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree', 'ExitWorktree', 'CronCreate', 'ScheduleWakeup'];
const PERMISSION = { ask: 'acceptEdits', auto: 'auto', full: 'bypassPermissions' };

/** 끝낼 때까지 열려 있는 입력. 작업 도중 추가 지시(steer)를 밀어 넣을 수 있다. */
class InputStream {
  items = [];
  closed = false;
  wake = null;
  push(text) {
    if (this.closed) return false;
    this.items.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });
    this.wake?.();
    return true;
  }
  close() {
    this.closed = true;
    this.wake?.();
  }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (this.items.length) yield this.items.shift();
      if (this.closed) return;
      await new Promise((r) => (this.wake = r));
    }
  }
}

export class ClaudeAgent {
  id = 'claude';
  name = 'Claude Code';
  npmPackage = '@anthropic-ai/claude-code';

  constructor(settings) {
    this.settings = settings;
  }

  exe() {
    return resolveExecutable('claude', this.settings().claudePath);
  }

  #base(exe) {
    return {
      pathToClaudeCodeExecutable: exe.file,
      env: childEnv({ CLAUDE_AGENT_SDK_CLIENT_APP: 'duoforge/0.1.0' }),
    };
  }

  async version() {
    const exe = this.exe();
    if (!exe) return null;
    return /\d+\.\d+\.\d+/.exec((await run(exe.cmd, [...exe.args, '--version'])).stdout)?.[0] || null;
  }

  update() {
    const exe = this.exe();
    return run(exe.cmd, [...exe.args, 'update'], { timeout: 300000 });
  }

  /** CLI가 직접 알려 주는 모델 목록과 로그인 상태. 모델 이름을 코드에 적어 두지 않는다. */
  async discover() {
    const exe = this.exe();
    if (!exe) throw new Error('Claude Code가 설치되어 있지 않습니다.');
    const input = new InputStream();
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 30000);
    const q = query({ prompt: input, options: { ...this.#base(exe), abortController: abort, settingSources: [], strictMcpConfig: true } });
    try {
      const [models, account, auth] = await Promise.all([q.supportedModels(), q.accountInfo(), run(exe.cmd, [...exe.args, 'auth', 'status', '--json'])]);
      const loggedIn = /"loggedIn":\s*(true|false)/.exec(auth.stdout)?.[1];
      const auto = models.find((m) => m.value === 'default');
      return {
        // 이 명령이 없는 예전 버전에서는 계정 정보가 있는지로 판단한다
        loggedIn: loggedIn ? loggedIn === 'true' : !!(account?.email || account?.subscriptionType || account?.apiKeySource),
        plan: account?.subscriptionType || account?.apiKeySource || '',
        autoModel: auto?.resolvedModel || '',
        models: models
          .filter((m) => m.value !== 'default')
          .map((m) => ({
            id: m.value,
            resolved: m.resolvedModel || m.value,
            name: m.displayName,
            description: m.description || '',
            efforts: m.supportsEffort ? m.supportedEffortLevels || [] : [],
            alias: !!m.resolvedModel && m.resolvedModel !== m.value, // 별칭은 새 버전이 나오면 저절로 옮겨 간다
            supportsAuto: !!m.supportsAutoMode,
          })),
      };
    } finally {
      clearTimeout(timer);
      input.close();
      q.close();
    }
  }

  async run({ cwd, prompt, system, model, effort, write, permission, schema, sessionId, servers, supportsAuto, signal, onEvent, onApproval, onSteerable, onUsage }) {
    const exe = this.exe();
    if (!exe) throw new Error('Claude Code가 설치되어 있지 않습니다.');
    const abort = new AbortController();
    const onAbort = () => abort.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) abort.abort();

    let mode = write ? PERMISSION[permission] : 'default';
    if (mode === 'auto' && supportsAuto === false) mode = 'acceptEdits';
    const input = new InputStream();
    input.push(prompt);
    onSteerable?.((text) => input.push(text));

    let stderr = '';
    const q = query({
      prompt: input,
      options: {
        ...this.#base(exe),
        cwd,
        abortController: abort,
        ...(model !== 'auto' && { model }),
        ...(effort !== 'auto' && { effort }),
        ...(sessionId && { resume: sessionId }),
        systemPrompt: { type: 'preset', preset: 'claude_code', append: system },
        permissionMode: mode,
        ...(mode === 'bypassPermissions' && { allowDangerouslySkipPermissions: true }),
        ...(write ? { disallowedTools: NO_TOOLS } : { tools: READ_TOOLS }),
        mcpServers: Object.fromEntries(
          Object.entries(servers).map(([k, s]) => [
            k,
            s.url ? { type: 'http', url: s.url, headers: s.headers || {} } : { type: 'stdio', command: s.command, args: s.args, env: s.env },
          ]),
        ),
        strictMcpConfig: true,
        ...(schema && { outputFormat: { type: 'json_schema', schema } }),
        stderr: (d) => (stderr = (stderr + d).slice(-2000)),
        canUseTool: async (tool, toolInput, opt) => {
          if (!write && tool.startsWith('Web')) return { behavior: 'allow', updatedInput: toolInput };
          if (!write) return { behavior: 'deny', message: '지금은 읽기 전용 단계입니다. 프로젝트 폴더 안의 파일만 읽어 주세요.' };
          const a = await onApproval({
            title: opt.title || `${opt.displayName || tool} 실행`,
            detail: toolInput.command || toolInput.file_path || JSON.stringify(toolInput, null, 2),
            reason: opt.decisionReason || opt.description || '',
            canRemember: !!opt.suggestions?.length && !opt.suppressAlwaysAllowRule,
            signal: opt.signal,
          });
          if (a.decision === 'deny') return { behavior: 'deny', message: a.message || '사용자가 거절했습니다. 다른 방법을 찾거나 작업을 멈추고 이유를 보고하세요.' };
          return {
            behavior: 'allow',
            updatedInput: toolInput,
            // 기억하기는 이 실행에만 적용한다. 사용자의 설정 파일은 바꾸지 않는다.
            ...(a.decision === 'allow_session' && { updatedPermissions: opt.suggestions.map((s) => ({ ...s, destination: 'session' })) }),
          };
        },
      },
    });

    try {
      let sid = sessionId;
      for await (const m of q) {
        if (m.session_id) sid = m.session_id;
        if (m.type === 'system' && m.subtype === 'init') {
          onEvent({ type: 'system', text: `모델 ${m.model}` });
          for (const s of m.mcp_servers || []) {
            if (s.status === 'failed') onEvent({ type: 'error', text: `${s.name} 도구 연결 실패` });
          }
        } else if (m.type === 'assistant') {
          for (const b of m.message.content) {
            if (b.type === 'text' && b.text.trim()) onEvent({ type: 'text', text: b.text.trim() });
            if (b.type === 'tool_use') {
              const e = describeTool(b);
              if (e) onEvent(e);
            }
          }
        } else if (m.type === 'user' && Array.isArray(m.message.content)) {
          for (const b of m.message.content) {
            if (b.type !== 'tool_result' || !b.is_error) continue;
            const t = typeof b.content === 'string' ? b.content : (b.content || []).map((c) => c.text || '').join('\n');
            onEvent({ type: 'warn', text: `도구 오류: ${clip(t.split('\n')[0], 200)}`, detail: clip(t, 2000) });
          }
        } else if (m.type === 'rate_limit_event') {
          const w = m.rate_limit_info?.unifiedWindows || {};
          onUsage?.({
            windows: [
              w.five_hour && { label: '5시간', used: w.five_hour.utilization, resetsAt: w.five_hour.resetsAt * 1000 },
              w.seven_day && { label: '7일', used: w.seven_day.utilization, resetsAt: w.seven_day.resetsAt * 1000 },
            ].filter(Boolean),
          });
        } else if (m.type === 'result') {
          if (m.queued_turn_count > 0) continue; // 도중에 넣은 추가 지시가 아직 남아 있다
          if (m.subtype !== 'success' || m.is_error) throw new Error(clip(m.errors?.join('\n') || m.result || m.subtype, 600));
          const u = Object.values(m.modelUsage || {});
          return {
            text: m.result,
            data: m.structured_output,
            sessionId: sid,
            costUsd: m.total_cost_usd, // 이어진 세션은 누적값
            tokens: u.reduce((n, x) => n + x.inputTokens + x.outputTokens + x.cacheReadInputTokens + x.cacheCreationInputTokens, 0),
          };
        }
      }
      throw new Error(`Claude Code가 결과 없이 종료되었습니다. ${stderr.trim().slice(-400)}`);
    } catch (e) {
      if (signal.aborted) throw Object.assign(new Error('중단됨'), { name: 'AbortError' });
      throw e;
    } finally {
      signal.removeEventListener('abort', onAbort);
      onSteerable?.(null);
      input.close();
      q.close();
    }
  }
}

function describeTool({ name, input = {} }) {
  if (name === 'StructuredOutput') return null;
  if (name === 'Bash' || name === 'PowerShell') return { type: 'command', text: input.description || clip(input.command, 160), detail: input.command };
  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(name)) return { type: 'file', text: input.file_path || input.notebook_path };
  if (name === 'Read') return { type: 'read', text: input.file_path };
  if (name === 'Glob' || name === 'Grep') return { type: 'read', text: `${name} ${input.pattern || ''}` };
  if (name.startsWith('mcp__')) {
    const [, server, ...tool] = name.split('__');
    return { type: 'mcp', text: `${server} · ${tool.join('__')}`, detail: clip(JSON.stringify(input, null, 2), 4000) };
  }
  return { type: 'tool', text: `${name} ${clip(input.description || input.query || input.url || '', 160)}`.trim() };
}
