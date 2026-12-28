import os from 'node:os';
import { killTree, resolveExecutable, run, spawnPiped } from '../cli.js';
import { clip, lineSplitter } from '../util.js';

/** `codex app-server`와 stdio로 주고받는 JSON-RPC 클라이언트 */
class AppServer {
  constructor(exe, cwd) {
    this.child = spawnPiped(exe.cmd, [...exe.args, 'app-server'], { cwd });
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = '';
    this.onNotify = () => {};
    this.onRequest = async () => {
      throw new Error('지원하지 않는 요청');
    };
    this.closed = new Promise((_, reject) => {
      const die = (msg) => {
        const e = new Error(msg);
        for (const p of this.pending.values()) p.reject(e);
        this.pending.clear();
        reject(e);
      };
      this.child.once('error', (e) => die(`Codex를 실행할 수 없습니다: ${e.message}`));
      this.child.once('exit', (c) => die(`Codex가 종료되었습니다(코드 ${c}). ${this.stderr.trim().slice(-400)}`));
    });
    this.closed.catch(() => {});
    this.child.stdin.on('error', () => {});
    this.child.stderr.on('data', (d) => (this.stderr = (this.stderr + d).slice(-4000)));
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', lineSplitter((l) => this.#line(l)));
  }

  #line(line) {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.method && m.id !== undefined) {
      this.onRequest(m.method, m.params).then(
        (result) => this.#send({ id: m.id, result }),
        (e) => this.#send({ id: m.id, error: { code: -32601, message: e.message } }),
      );
    } else if (m.method) this.onNotify(m.method, m.params);
    else {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (m.error) p?.reject(new Error(m.error.message));
      else p?.resolve(m.result);
    }
  }

  #send(o) {
    this.child.stdin.write(JSON.stringify(o) + '\n');
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (this.child.exitCode !== null) return reject(new Error('Codex가 이미 종료되었습니다.'));
      this.pending.set(id, { resolve, reject });
      this.#send({ id, method, params });
    });
  }

  async init() {
    await this.request('initialize', { clientInfo: { name: 'duoforge', title: 'DuoForge', version: '0.1.0' } });
    this.#send({ method: 'initialized' });
  }

  close() {
    killTree(this.child);
  }
}

const POLICY = {
  ask: { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'workspace-write' },
  auto: { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write' },
  full: { approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: 'danger-full-access' },
};
const MCP_APPROVAL = { ask: 'prompt', auto: 'auto', full: 'approve' };

const usageWindows = (r) => ({
  windows: [r?.primary, r?.secondary].filter(Boolean).map((w) => ({
    label: !w.windowDurationMins ? '사용량' : w.windowDurationMins >= 1440 ? `${Math.round(w.windowDurationMins / 1440)}일` : `${Math.round(w.windowDurationMins / 60)}시간`,
    used: w.usedPercent / 100,
    resetsAt: w.resetsAt ? w.resetsAt * 1000 : null,
  })),
});

export class CodexAgent {
  id = 'codex';
  name = 'Codex';
  npmPackage = '@openai/codex';

  constructor(settings) {
    this.settings = settings;
  }

  exe() {
    return resolveExecutable('codex', this.settings().codexPath);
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

  async discover() {
    const exe = this.exe();
    if (!exe) throw new Error('Codex가 설치되어 있지 않습니다.');
    const srv = new AppServer(exe, os.homedir());
    const timer = setTimeout(() => srv.close(), 30000);
    try {
      await srv.init();
      const { account, requiresOpenaiAuth } = await srv.request('account/read');
      const data = [];
      let cursor = null;
      do {
        const r = await srv.request('model/list', { cursor });
        data.push(...r.data);
        cursor = r.nextCursor;
      } while (cursor);
      const loggedIn = !!account || !requiresOpenaiAuth;
      const limits = account?.type === 'chatgpt' ? await srv.request('account/rateLimits/read').catch(() => null) : null;
      return {
        loggedIn,
        plan: account?.planType || (account?.type === 'apiKey' ? 'API 키' : account?.type || ''),
        autoModel: data.find((m) => m.isDefault)?.model || '',
        usage: limits ? usageWindows(limits.rateLimits) : undefined,
        models: data
          .filter((m) => !m.hidden)
          .map((m) => ({
            id: m.model,
            resolved: m.model,
            name: m.displayName,
            description: m.description,
            efforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort),
            alias: false,
            supportsAuto: true,
          })),
      };
    } finally {
      clearTimeout(timer);
      srv.close();
    }
  }

  async run({ cwd, prompt, system, model, effort, write, permission, schema, sessionId, servers, signal, onEvent, onApproval, onSteerable, onUsage }) {
    const exe = this.exe();
    if (!exe) throw new Error('Codex가 설치되어 있지 않습니다.');
    const srv = new AppServer(exe, cwd);
    const onAbort = () => srv.close();
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) srv.close();
    let lastText = '';
    let tokens = 0;

    try {
      const turnDone = new Promise((resolve, reject) => {
        srv.onNotify = (method, p) => {
          if (method === 'turn/completed') {
            // 하위 에이전트의 턴 완료는 무시한다
            if (threadId && p.threadId !== threadId) return;
            if (p.turn.status === 'completed') resolve();
            else reject(new Error(p.turn.error?.message || `Codex 턴이 ${p.turn.status} 상태로 끝났습니다.`));
          } else if (method === 'item/completed') {
            if (threadId && p.threadId !== threadId) return;
            if (p.item.type === 'agentMessage' && p.item.text) lastText = p.item.text;
            const e = describeItem(p.item, !!schema);
            if (e) onEvent(e);
          } else if (method === 'thread/tokenUsage/updated') tokens = p.tokenUsage.total.totalTokens;
          else if (method === 'account/rateLimits/updated') onUsage?.(usageWindows(p.rateLimits));
          else if (method === 'error' && p.willRetry) onEvent({ type: 'warn', text: `재시도 중: ${clip(p.error.message, 200)}` });
          else if (method === 'mcpServer/startupStatus/updated' && p.status === 'failed') onEvent({ type: 'error', text: `${p.name} 도구 연결 실패: ${clip(p.error, 200)}` });
          else if (method === 'model/rerouted') onEvent({ type: 'warn', text: '요청한 모델 대신 다른 모델로 전환되었습니다.', detail: JSON.stringify(p) });
        };
      });
      turnDone.catch(() => {});
      srv.onRequest = (method, p) => this.#answer(method, p, { write, onApproval, signal });

      let threadId = null;
      await srv.init();

      // 사용자가 전역 설정에 등록해 둔 MCP 서버는 끈다. 그대로 두면 허브의 에디터 잠금을 거치지 않고
      // 두 작업이 동시에 같은 에디터를 조작할 수 있다.
      const { config } = await srv.request('config/read', { cwd });
      const mcp = Object.fromEntries(Object.keys(config?.mcp_servers || {}).map((k) => [k, { enabled: false }]));
      for (const [k, s] of Object.entries(servers)) {
        mcp[k] = {
          ...(s.url ? { url: s.url, http_headers: s.headers || {} } : { command: s.command, args: s.args, env: s.env }),
          enabled: true,
          startup_timeout_sec: 90,
          tool_timeout_sec: 600,
          default_tools_approval_mode: MCP_APPROVAL[permission],
        };
      }
      const policy = write ? POLICY[permission] : { approvalPolicy: 'never', sandbox: 'read-only' };
      const params = {
        cwd,
        ...policy,
        ...(model !== 'auto' && { model }),
        developerInstructions: system,
        config: { mcp_servers: mcp, ...(write && permission !== 'full' && { sandbox_workspace_write: { network_access: true } }) },
      };
      const started = sessionId ? await srv.request('thread/resume', { threadId: sessionId, ...params }) : await srv.request('thread/start', params);
      threadId = started.thread.id;
      onEvent({ type: 'system', text: `모델 ${started.model}` });

      const { turn } = await srv.request('turn/start', {
        threadId,
        input: [{ type: 'text', text: prompt, text_elements: [] }],
        ...(effort !== 'auto' && { effort }),
        ...(schema && { outputSchema: schema }),
      });
      onSteerable?.((text) => {
        srv.request('turn/steer', { threadId, expectedTurnId: turn.id, input: [{ type: 'text', text, text_elements: [] }] }).catch((e) =>
          onEvent({ type: 'warn', text: `추가 지시를 바로 전달하지 못했습니다. 다음 단계에서 전달됩니다. (${clip(e.message, 100)})` }),
        );
        return true;
      });
      await Promise.race([turnDone, srv.closed]);

      return { text: lastText, data: schema ? parseJson(lastText) : undefined, sessionId: threadId, tokens, costUsd: null };
    } catch (e) {
      if (signal.aborted) throw Object.assign(new Error('중단됨'), { name: 'AbortError' });
      throw e;
    } finally {
      signal.removeEventListener('abort', onAbort);
      onSteerable?.(null);
      srv.close();
    }
  }

  async #answer(method, p, { write, onApproval, signal }) {
    const ask = async (title, detail, reason) => {
      if (!write) return 'deny';
      return (await onApproval({ title, detail, reason: reason || '', canRemember: true, signal })).decision;
    };
    const toDecision = { allow: 'accept', allow_session: 'acceptForSession', deny: 'decline' };
    switch (method) {
      case 'item/commandExecution/requestApproval':
        return { decision: toDecision[await ask('명령 실행', p.command || JSON.stringify(p.networkApprovalContext || {}), p.reason)] };
      case 'item/fileChange/requestApproval':
        return { decision: toDecision[await ask('파일 변경', p.grantRoot || '작업 폴더 밖의 파일을 바꾸려고 합니다.', p.reason)] };
      case 'item/permissions/requestApproval': {
        const d = await ask('추가 권한', JSON.stringify(p.permissions, null, 2), p.reason);
        return { permissions: d === 'deny' ? {} : p.permissions, scope: d === 'allow_session' ? 'session' : 'turn' };
      }
      case 'mcpServer/elicitation/request': {
        if (p.mode === 'url') return { action: 'decline', content: null, _meta: null };
        const d = await ask(`${p.serverName} 도구 사용`, p.message, '');
        return d === 'deny'
          ? { action: 'decline', content: null, _meta: null }
          : { action: 'accept', content: {}, _meta: d === 'allow_session' ? { persist: 'session' } : null };
      }
      case 'item/tool/requestUserInput':
        return {
          answers: Object.fromEntries((p.questions || []).map((q) => [q.id, { answers: ['지금은 직접 답할 수 없습니다. 최선의 판단으로 진행하고, 꼭 필요하면 결과의 question에 적어 주세요.'] }])),
        };
      default:
        throw new Error(`지원하지 않는 요청: ${method}`);
    }
  }
}

export function parseJson(text) {
  for (const t of [text, /```(?:json)?\s*([\s\S]+?)```/.exec(text)?.[1], text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)]) {
    try {
      const v = JSON.parse(t);
      if (v && typeof v === 'object') return v;
    } catch {
      /* 다음 형태 시도 */
    }
  }
  return undefined;
}

function describeItem(it, structured) {
  switch (it.type) {
    case 'agentMessage':
      return structured && it.text.trimStart().startsWith('{') ? null : { type: 'text', text: it.text };
    case 'commandExecution':
      return { type: it.exitCode ? 'warn' : 'command', text: clip(it.command, 160) + (it.exitCode ? ` → 코드 ${it.exitCode}` : ''), detail: clip(`${it.command}\n\n${it.aggregatedOutput || ''}`, 4000) };
    case 'fileChange':
      return { type: 'file', text: it.changes.map((c) => c.path).join(', ') };
    case 'mcpToolCall':
      return { type: it.error ? 'warn' : 'mcp', text: `${it.server} · ${it.tool}${it.error ? ` 오류: ${clip(it.error.message, 160)}` : ''}`, detail: clip(JSON.stringify(it.arguments, null, 2), 4000) };
    case 'webSearch':
      return { type: 'tool', text: `웹 검색 ${clip(it.query || '', 160)}` };
    case 'collabAgentToolCall':
      return { type: 'tool', text: `하위 에이전트 ${it.tool}` };
    default:
      return null;
  }
}
