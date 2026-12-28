import fs from 'node:fs';
import path from 'node:path';
import * as P from './agents/prompts.js';
import * as S from './agents/schemas.js';
import { Git } from './git.js';
import { Semaphore } from './locks.js';
import { toTask, validatePlan } from './plan.js';
import { clip, HubError, newId, now } from './util.js';

export const STAGES = ['analyze', 'discuss', 'plan', 'approve', 'build', 'verify'];
export const ACTIVE = ['running', 'paused'];
const NAME = { claude: 'Claude Code', codex: 'Codex' };
const SESSION_LOST = /no conversation found|no rollout found|thread not found|session .*not found/i;

export function createMission({ project, prompt, config, parent }) {
  return {
    id: newId('m'),
    projectId: project.id,
    title: clip(prompt.trim().split('\n')[0], 60),
    prompt: prompt.trim(),
    parentId: parent?.id || null,
    parentSummary: parent ? summarize(parent) : '',
    config,
    status: 'running',
    stage: 'analyze',
    stages: Object.fromEntries(STAGES.map((s) => [s, { status: 'pending', startedAt: null, endedAt: null }])),
    createdAt: now(),
    endedAt: null,
    error: null,
    round: 0,
    consensus: null,
    discussion: [],
    plan: null,
    tasks: [],
    notes: [],
    requests: [],
    active: {},
    sessions: {},
    usage: {},
    git: null,
    report: null,
    seq: 0,
  };
}

const summarize = (m) =>
  [`지시: ${m.prompt}`, m.report?.summary && `결과: ${m.report.summary}`, m.report?.remaining?.length && `남은 일: ${m.report.remaining.join(' / ')}`]
    .filter(Boolean)
    .join('\n');

/** 미션 하나를 처음부터 끝까지 진행한다. 모든 상태는 m에 있으므로 허브를 껐다 켜도 멈춘 단계부터 이어 간다. */
export class MissionRunner {
  constructor(hub, m) {
    this.hub = hub;
    this.m = m;
    this.project = hub.project(m.projectId);
    this.ctrl = new AbortController();
    this.sem = new Semaphore(m.config.concurrency);
    this.agents = ['claude', 'codex'].filter((a) => m.config.agents[a].enabled);
    this.lead = this.agents.includes(m.config.lead) ? m.config.lead : this.agents[0];
    this.solo = this.agents.length === 1;
    this.pending = new Map(); // 사용자의 응답을 기다리는 요청
    this.live = new Map(); // 실행 중인 턴
    this.wakers = new Set();
    this.git = new Git(this.project.path);
    this.repo = m.git && new Git(m.git.root);
    this.mainLock = `workspace:${this.project.path}`;
  }

  get signal() {
    return this.ctrl.signal;
  }

  touch() {
    this.hub.touch(this.m);
  }

  poke() {
    for (const w of this.wakers) w();
    this.wakers.clear();
  }

  changed() {
    return new Promise((r) => this.wakers.add(r));
  }

  event(type, text, extra = {}) {
    const e = { seq: ++this.m.seq, ts: now(), stage: this.m.stage, type, text, ...extra };
    this.hub.event(this.m, e);
  }

  say(entry) {
    this.m.discussion.push({ id: newId('c'), ts: now(), stage: this.m.stage, ...entry });
    this.touch();
  }

  async start() {
    const { m } = this;
    Object.assign(m, { status: 'running', error: null, endedAt: null, requests: [], active: {} });
    try {
      for (const stage of STAGES.slice(STAGES.indexOf(m.stage))) {
        m.stage = stage;
        const st = m.stages[stage];
        Object.assign(st, { status: 'active', startedAt: st.startedAt || now(), endedAt: null });
        this.touch();
        const skipped = (await this[stage]()) === 'skipped';
        Object.assign(st, { status: skipped ? 'skipped' : 'done', endedAt: now() });
      }
      m.status = 'done';
      this.event('system', '미션을 마쳤습니다.');
    } catch (e) {
      if (this.stopReason) m.status = this.stopReason;
      else {
        m.status = 'failed';
        m.error = e.message;
        this.event('error', e.message);
      }
      m.stages[m.stage].status = 'stopped';
    } finally {
      this.ctrl.abort();
      Object.assign(m, { endedAt: now(), requests: [], active: {} });
      this.touch();
    }
  }

  stop(reason) {
    this.stopReason ||= reason;
    this.ctrl.abort();
    this.poke();
  }

  pause(on) {
    if (!ACTIVE.includes(this.m.status)) return;
    this.m.status = on ? 'paused' : 'running';
    this.event('system', on ? '일시정지: 지금 하던 작업까지만 마치고 멈춥니다.' : '다시 진행합니다.');
    this.poke();
    this.touch();
  }

  /* ---------- 사용자와의 상호작용 ---------- */

  request(r, signal = this.signal) {
    return new Promise((resolve, reject) => {
      const id = newId('q');
      const done = () => {
        signal.removeEventListener('abort', onAbort);
        this.pending.delete(id);
        this.m.requests = this.m.requests.filter((x) => x.id !== id);
        this.touch();
      };
      const onAbort = () => {
        done();
        reject(Object.assign(new Error('중단됨'), { name: 'AbortError' }));
      };
      if (signal.aborted) return reject(Object.assign(new Error('중단됨'), { name: 'AbortError' }));
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, (answer) => {
        done();
        resolve(answer);
      });
      this.m.requests.push({ id, ts: now(), stage: this.m.stage, ...r });
      this.touch();
      this.hub.notify(this.m, r.title);
    });
  }

  respond(id, answer) {
    const fn = this.pending.get(id);
    if (!fn) throw new HubError('이미 처리되었거나 없는 요청입니다.', 404);
    fn(answer);
  }

  async addNote(text) {
    const n = { id: newId('n'), ts: now(), text };
    this.m.notes.push(n);
    this.say({ kind: 'user', agent: 'user', text });
    await Promise.all(
      [...this.live.values()].map(async (t) => {
        const index = this.m.notes.length;
        if (t.steer && (await t.steer(`사용자의 추가 지시입니다. 지금 작업에 관련된 부분만 반영하세요.\n\n${text}`))) t.notesSeen = Math.max(t.notesSeen, index);
      }),
    );
  }

  /* ---------- 에이전트 호출 ---------- */

  async turn({ agent, key, context = '', prompt = '', write = false, schema, cwd, connectors = [], task = null, label }) {
    while (this.m.status === 'paused' && !this.signal.aborted) await this.changed();
    const release = await this.sem.acquire(this.signal);
    const slot = newId('s');
    const { m } = this;
    const live = { steer: null, notesSeen: 0 };
    const conf = m.config.agents[agent];
    const model = task?.model || conf.model;
    let effort = task?.effort || conf.effort;
    const info = this.hub.registry.modelInfo(agent, model);
    if (info && effort !== 'auto' && !info.efforts.includes(effort)) effort = 'auto';
    const tag = { agent, ...(task && { taskId: task.id }) };
    const onEvent = (e) => {
      if (m.active[slot]) m.active[slot].last = clip(e.text, 200);
      this.event(e.type, e.text, { ...tag, ...(e.detail && { detail: e.detail }) });
    };
    m.active[slot] = { ...tag, label, startedAt: now(), last: '', model: info?.name || model };
    this.live.set(slot, live);
    this.touch();
    try {
      const servers = {};
      for (const c of connectors) servers[c.id] = await this.hub.connectors.serverFor(c);
      const call = async (text) => {
        const known = m.sessions[key];
        const seen = known?.notesSeen || 0;
        const full = [known ? '' : context, text].filter(Boolean).join('\n\n') + P.notesBlock(m.notes.slice(seen));
        live.notesSeen = m.notes.length;
        const r = await this.hub.agents[agent].run({
          cwd,
          prompt: full,
          system: P.systemPrompt({ agent, solo: this.solo, project: this.project }),
          model,
          effort,
          write,
          permission: m.config.permission,
          schema,
          sessionId: known?.id,
          servers,
          supportsAuto: info?.supportsAuto,
          signal: this.signal,
          onEvent,
          onUsage: (u) => this.hub.registry.setUsage(agent, u),
          onSteerable: (fn) => (live.steer = fn),
          onApproval: ({ signal, ...a }) =>
            this.request({ kind: 'approval', ...tag, ...a }, signal ? AbortSignal.any([signal, this.signal]) : undefined).catch(() => ({ decision: 'deny' })),
        });
        m.sessions[key] = { id: r.sessionId, notesSeen: live.notesSeen };
        m.usage[r.sessionId] = { agent, tokens: r.tokens || 0, costUsd: r.costUsd ?? null };
        return r;
      };
      let r;
      try {
        r = await call(prompt);
      } catch (e) {
        if (!m.sessions[key] || !SESSION_LOST.test(e.message)) throw e;
        delete m.sessions[key];
        onEvent({ type: 'warn', text: '이전 대화를 찾지 못해 새 대화로 이어 갑니다.' });
        r = await call(prompt);
      }
      let missing = missingKeys(schema, r.data);
      if (missing.length) {
        r = await call(P.reformat(missing));
        missing = missingKeys(schema, r.data);
        if (missing.length) throw new HubError(`${NAME[agent]}의 답이 정해진 형식에 맞지 않습니다(누락: ${missing.join(', ')}).`);
      }
      return r.data;
    } finally {
      delete m.active[slot];
      this.live.delete(slot);
      release();
      this.touch();
    }
  }

  planTurn(agent, label, prompt, schema) {
    return this.turn({
      agent,
      key: `${agent}:plan`,
      context: P.brief({ mission: this.m, connectors: this.available }),
      prompt,
      schema,
      cwd: this.project.path,
      label,
    });
  }

  /** 이 미션에서 쓰기로 고른 도구 */
  get available() {
    return this.hub.connectors.list().filter((c) => c.enabled && this.m.config.connectors.includes(c.id));
  }

  /** 양쪽을 동시에 돌리되, 한쪽이 실패해도 다른 쪽 결과는 남긴다. 다시 시도하면 빠진 쪽만 돈다. */
  async both(fn) {
    const rs = await Promise.allSettled(this.agents.map(fn));
    const bad = rs.findIndex((r) => r.status === 'rejected');
    if (bad >= 0) throw this.signal.aborted ? rs[bad].reason : new HubError(`${NAME[this.agents[bad]]}: ${rs[bad].reason.message}`);
  }

  /* ---------- 단계 ---------- */

  async analyze() {
    await this.hub.connectors.refresh();
    await this.both(async (agent) => {
      if (this.m.discussion.some((d) => d.kind === 'proposal' && d.agent === agent)) return;
      const data = await this.planTurn(agent, '프로젝트 분석', P.analyze(), S.PROPOSAL);
      this.say({ kind: 'proposal', agent, text: data.message, data });
    });
  }

  async discuss() {
    const { m } = this;
    if (this.solo || !m.config.rounds) return 'skipped';
    const reply = (agent, round) => m.discussion.find((d) => d.kind === 'reply' && d.agent === agent && d.round === round);
    // 동시에 답하면 서로 상대 안으로 갈아타는 엇갈림이 생기므로 번갈아 말한다. 마지막 말은 계획 담당이 한다.
    const order = [this.agents.find((a) => a !== this.lead), this.lead];
    for (let round = m.round + 1; round <= m.config.rounds; round++) {
      for (const agent of order) {
        if (reply(agent, round)) continue;
        const partner = order.find((a) => a !== agent);
        const data = await this.planTurn(
          agent,
          `논의 ${round}회차`,
          P.discuss({
            partner,
            round,
            rounds: m.config.rounds,
            partnerProposal: round === 1 ? m.discussion.find((d) => d.kind === 'proposal' && d.agent === partner).data : null,
            partnerMessage: reply(partner, round) || reply(partner, round - 1),
          }),
          S.DISCUSS,
        );
        this.say({ kind: 'reply', agent, round, text: data.message, agree: data.agree, issues: data.open_issues });
      }
      m.round = round;
      m.consensus = this.agents.every((a) => reply(a, round).agree);
      if (m.consensus) break;
    }
  }

  async plan() {
    const transcript = this.solo ? '' : this.m.discussion.filter((d) => ['proposal', 'reply'].includes(d.kind)).map((d) => `[${NAME[d.agent]}] ${d.text}${d.issues?.length ? `\n쟁점: ${d.issues.join(' / ')}` : ''}`).join('\n\n');
    const { lead, agents } = this;
    let data = await this.checkedPlan(P.makePlan({ mission: this.m, agents, connectors: this.available, transcript: clip(transcript, 30000) }), '계획 작성');
    this.say({ kind: 'plan', agent: lead, text: data.summary });
    if (!this.solo) {
      const partner = agents.find((a) => a !== lead);
      const check = await this.planTurn(partner, '계획 확인', P.checkPlan(data), S.PLAN_CHECK);
      this.say({ kind: 'check', agent: partner, text: check.message, agree: check.approve, issues: check.changes });
      if (check.changes.length) {
        data = await this.checkedPlan(P.revisePlan(`${NAME[partner]}가`, check.changes), '계획 수정');
        this.say({ kind: 'plan', agent: lead, text: data.summary });
      }
    }
    this.setPlan(data);
  }

  async checkedPlan(prompt, label) {
    const connectors = this.available.map((c) => c.id);
    const schema = S.plan(this.agents, connectors);
    let data = await this.planTurn(this.lead, label, prompt, schema);
    for (let i = 0; ; i++) {
      const errors = validatePlan(data, { agents: this.agents, connectors });
      if (!errors.length) return data;
      if (i === 2) throw new HubError(`실행할 수 없는 계획입니다: ${errors.join(' ')}`);
      this.event('warn', `계획 자동 점검에서 문제를 찾아 고칩니다: ${errors[0]}`);
      data = await this.planTurn(this.lead, '계획 수정', P.revisePlan('허브의 자동 점검이', errors), schema);
    }
  }

  setPlan(data) {
    this.m.plan = { summary: data.summary, decisions: data.decisions };
    this.m.tasks = data.tasks.map(toTask);
    this.touch();
  }

  async approve() {
    if (this.m.config.autoApprove) return 'skipped';
    for (;;) {
      const a = await this.request({ kind: 'plan', title: '계획을 확인하고 제작을 시작해 주세요' });
      if (a.decision === 'approve') return;
      this.say({ kind: 'user', agent: 'user', text: a.message });
      const data = await this.checkedPlan(P.revisePlan('사용자가', [a.message]), '계획 수정');
      this.say({ kind: 'plan', agent: this.lead, text: data.summary });
      this.setPlan(data);
    }
  }

  async build() {
    const { m } = this;
    await this.prepareGit();
    for (const t of m.tasks) if (['running', 'blocked'].includes(t.status)) t.status = 'pending';
    const running = new Map();
    for (;;) {
      if (this.signal.aborted) {
        await Promise.allSettled(running.values());
        throw new Error('중단됨');
      }
      const by = Object.fromEntries(m.tasks.map((t) => [t.id, t]));
      for (const t of m.tasks) {
        if (t.status !== 'pending' && t.status !== 'blocked') continue;
        const deps = t.dependsOn.map((d) => by[d]);
        t.status = deps.some((d) => ['failed', 'blocked'].includes(d.status)) ? 'blocked' : 'pending';
        if (t.status === 'pending' && m.status === 'running' && !running.has(t.id) && deps.every((d) => ['done', 'skipped'].includes(d.status))) {
          running.set(
            t.id,
            this.runTask(t).finally(() => {
              running.delete(t.id);
              this.poke();
            }),
          );
        }
      }
      this.touch();
      if (!running.size) {
        if (m.tasks.every((t) => ['done', 'skipped'].includes(t.status))) return;
        if (m.status === 'running' && !m.tasks.some((t) => t.status === 'pending')) {
          this.hub.notify(m, '실패한 작업을 확인해 주세요');
        }
      }
      await this.changed();
    }
  }

  async verify() {
    const { m } = this;
    const used = new Set(m.tasks.filter((t) => t.status === 'done').flatMap((t) => t.tools));
    await this.hub.connectors.refresh();
    const connectors = this.available.filter((c) => used.has(c.id) && c.status?.online);
    const release = await this.hub.locks.acquire([this.mainLock, ...connectors.filter((c) => c.exclusive).map((c) => `connector:${c.id}`)], { signal: this.signal });
    try {
      await this.syncMain();
      const report = await this.turn({
        agent: this.lead,
        key: `${this.lead}:verify`,
        context: P.verify({ mission: m, connectors }),
        prompt: m.sessions[`${this.lead}:verify`] ? P.retry('') : '',
        write: true,
        schema: S.VERIFY,
        cwd: this.project.path,
        connectors,
        label: '통합 검증',
      });
      await this.syncMain('DuoForge: 통합 검증 중 수정');
      m.report = report;
    } finally {
      release();
    }
  }

  /* ---------- 작업공간 ---------- */

  async prepareGit() {
    const { m } = this;
    let st = await this.git.status();
    if (!st.repo || !st.hasCommit) throw new HubError('프로젝트가 git으로 관리되지 않습니다. 프로젝트를 다시 등록해 주세요.');
    const repo = this.git.at(st.root);
    if (m.git) {
      if (st.branch !== m.git.branch) {
        if (st.dirtyCount) throw new HubError(`프로젝트가 다른 브랜치(${st.branch})에 있고 저장하지 않은 변경이 있습니다. 정리한 뒤 다시 시도해 주세요.`);
        await repo.git('checkout', m.git.branch);
      } else if (await repo.stash(`DuoForge ${m.id}: 중단된 작업의 변경`)) {
        this.event('warn', '중단된 작업이 남긴 변경을 git stash에 보관했습니다.');
      }
      return;
    }
    while (st.dirtyCount) {
      const choice =
        m.config.onDirty === 'commit'
          ? 'commit'
          : (
              await this.request({
                kind: 'choice',
                title: '커밋하지 않은 변경이 있습니다',
                detail: `${st.dirty.join('\n')}${st.dirtyCount > st.dirty.length ? `\n외 ${st.dirtyCount - st.dirty.length}개` : ''}`,
                reason: '이 변경을 저장해야 에이전트들이 같은 상태에서 시작할 수 있습니다.',
                options: [
                  { id: 'commit', label: `${st.branch}에 커밋하고 시작`, primary: true },
                  { id: 'recheck', label: '직접 정리했습니다. 다시 확인' },
                ],
              })
            ).decision;
      if (choice === 'commit') await repo.commitAll('DuoForge: 미션 시작 전 작업 저장');
      st = await this.git.status();
    }
    if (!st.branch) throw new HubError('git이 브랜치가 아닌 특정 커밋에 있습니다(detached HEAD). 브랜치로 이동한 뒤 다시 시도해 주세요.');
    const branch = `duoforge/${m.id}`;
    await repo.git('checkout', '-b', branch);
    m.git = { root: st.root, rel: path.relative(st.root, fs.realpathSync(this.project.path)), base: st.branch, branch, baseCommit: await repo.head(), outcome: null };
    this.repo = repo;
    this.event('system', `작업 브랜치 ${branch}를 만들었습니다. 원래 브랜치 ${st.branch}는 그대로 둡니다.`);
  }

  /** 에디터가 만든 파일(.meta 등)이나 사용자가 직접 고친 내용을 미션 브랜치에 저장한다. mainLock을 쥔 상태에서 부른다. */
  async syncMain(message = 'DuoForge: 에디터와 사용자의 변경 저장') {
    const branch = (await this.repo.git('symbolic-ref', '--short', 'HEAD')).trim();
    if (branch !== this.m.git.branch) throw new HubError(`프로젝트의 브랜치가 ${branch}(으)로 바뀌어 있습니다. ${this.m.git.branch}(으)로 돌려놓고 다시 시도해 주세요.`);
    await this.repo.commitAll(message);
  }

  async lock(t, names) {
    const release = await this.hub.locks.acquire(names, {
      signal: this.signal,
      onWait: (busy) => {
        t.waitingFor = busy.map((n) => (n.startsWith('connector:') ? this.hub.connectors.get(n.slice(10)).name : '프로젝트 폴더')).join(', ') || '앞선 작업';
        this.touch();
      },
    });
    t.waitingFor = null;
    this.touch();
    return release;
  }

  async runTask(t) {
    const { m } = this;
    const previousError = t.error;
    Object.assign(t, { status: 'running', startedAt: t.startedAt || now(), endedAt: null, error: null, attempts: t.attempts + 1 });
    this.touch();
    try {
      let connectors = t.tools.map((id) => this.hub.connectors.get(id));
      connectors = await this.ensureOnline(t, connectors);
      const exclusive = connectors.filter((c) => c.exclusive).map((c) => `connector:${c.id}`);
      if (connectors.some((c) => c.mainWorkspace)) {
        const release = await this.lock(t, [this.mainLock, ...exclusive]);
        try {
          await this.syncMain();
          const base = await this.repo.head();
          await this.work(t, { cwd: this.project.path, git: this.repo, base, inMain: true, connectors, exclusive: [], previousError });
          t.phase = 'merge';
          await this.repo.commitAll(this.commitMessage(t));
        } catch (e) {
          if (await this.repo.stash(`DuoForge ${m.id}/${t.id}: 끝나지 않은 작업`)) this.event('warn', '끝나지 않은 변경을 git stash에 보관했습니다.', { taskId: t.id });
          throw e;
        } finally {
          release();
        }
      } else {
        const dir = path.join(this.hub.store.worktreeRoot(m.id), t.id);
        if (!t.base || !fs.existsSync(dir)) {
          const release = await this.hub.locks.acquire([`git:${m.git.root}`], { signal: this.signal });
          try {
            t.base = await this.repo.git('rev-parse', m.git.branch);
            t.branch = `duoforge-tasks/${m.id}/${t.id}`;
            t.phase = null;
            await this.repo.addWorktree(dir, t.branch, t.base);
          } finally {
            release();
          }
        }
        const git = this.repo.at(dir);
        const cwd = path.join(dir, m.git.rel);
        fs.mkdirSync(cwd, { recursive: true });
        const ctx = { cwd, git, base: t.base, inMain: false, connectors, exclusive, previousError };
        if (t.phase !== 'merge') await this.work(t, ctx);
        await this.mergeTask(t, ctx, dir);
      }
      Object.assign(t, { status: 'done', phase: null });
      this.event('system', `작업 완료: ${t.title}`, { taskId: t.id, agent: t.assignee });
    } catch (e) {
      t.status = this.signal.aborted ? 'pending' : 'failed';
      if (!this.signal.aborted) {
        t.error = clip(e.message, 800);
        this.event('error', `작업 실패: ${t.error}`, { taskId: t.id, agent: t.assignee });
      }
    } finally {
      Object.assign(t, { endedAt: now(), waitingFor: null });
      this.touch();
    }
  }

  async ensureOnline(t, connectors) {
    for (;;) {
      if (!connectors.length) return connectors;
      await this.hub.connectors.refresh();
      const status = Object.fromEntries(this.hub.connectors.list().map((c) => [c.id, c.status]));
      connectors = connectors.map((c) => ({ ...c, status: status[c.id] }));
      const off = connectors.filter((c) => !c.status?.online);
      if (!off.length) return connectors;
      const { decision } = await this.request({
        kind: 'choice',
        taskId: t.id,
        title: `"${t.title}" 작업에 ${off.map((c) => c.name).join(', ')} 연결이 필요합니다`,
        detail: off.map((c) => c.status?.note).filter(Boolean).join('\n'),
        options: [
          { id: 'recheck', label: '켰습니다. 다시 확인', primary: true },
          { id: 'without', label: '이 도구 없이 진행' },
        ],
      });
      if (decision === 'without') return connectors.filter((c) => c.status?.online);
    }
  }

  async work(t, { cwd, git, base, inMain, connectors, exclusive, previousError }) {
    const { m } = this;
    const agent = t.assignee;
    const key = `${agent}:task:${t.id}`;
    const live = ['pending', 'running'];
    const context = P.execute({
      mission: m,
      task: { ...t, tools: connectors.map((c) => c.id) },
      deps: m.tasks.filter((x) => t.dependsOn.includes(x.id)),
      others: m.tasks.filter((x) => x !== t && live.includes(x.status) && !t.dependsOn.includes(x.id) && !x.dependsOn.includes(t.id)),
      connectors,
      inMain,
      resumed: t.attempts > 1,
    });
    const turn = async (prompt, label) => {
      const release = exclusive.length ? await this.lock(t, exclusive) : () => {};
      try {
        let r = await this.turn({ agent, key, context, prompt, write: true, schema: S.TASK_RESULT, cwd, connectors, task: t, label });
        while (r.status === 'blocked') {
          const a = await this.request({ kind: 'question', agent, taskId: t.id, title: r.question || r.summary, detail: r.summary });
          r = await this.turn({ agent, key, context, prompt: P.answer(a.message), write: true, schema: S.TASK_RESULT, cwd, connectors, task: t, label });
        }
        t.result = { summary: r.summary, handoff: r.handoff, checks: r.checks };
      } finally {
        release();
      }
    };
    const capture = async () => {
      const c = await git.changes(base);
      t.changedFiles = c.files;
      this.hub.saveDiff(m, t, c.diff);
      return c;
    };

    t.phase = 'work';
    t.unresolved = [];
    await turn(m.sessions[key] ? P.retry(previousError) : '', t.title);
    const max = m.config.reviewRounds;
    for (let round = 0; ; round++) {
      const { files, diff } = await capture();
      if (!max || !files.length) return;
      t.phase = 'review';
      const reviewer = this.agents.find((a) => a !== agent) || agent;
      const rv = await this.turn({
        agent: reviewer,
        key: `${reviewer}:review:${t.id}:${t.reviews.length}`,
        context: P.review({ mission: m, task: t, files, diff }),
        schema: S.REVIEW,
        cwd,
        task: { id: t.id }, // 작업별 모델 지정은 담당자에게만 적용한다
        label: `검토: ${t.title}`,
      });
      t.reviews.push({ agent: reviewer, ts: now(), ...rv });
      this.say({ kind: 'review', agent: reviewer, taskId: t.id, text: rv.message, agree: rv.verdict === 'approve', issues: rv.issues.map((i) => `${i.file ? `${i.file}: ` : ''}${i.detail}`) });
      if (rv.verdict === 'approve') return;
      if (round >= max) {
        t.unresolved = rv.issues.filter((i) => i.severity !== 'minor');
        this.event('warn', '검토 지적이 남았지만 정해진 수정 횟수를 채워 다음으로 넘어갑니다.', { taskId: t.id });
        return;
      }
      t.phase = 'fix';
      await turn(P.fix(rv), `수정: ${t.title}`);
    }
  }

  commitMessage(t) {
    return `${t.title}\n\n${t.result?.summary || ''}\n\nDuoForge ${this.m.id}/${t.id} · ${NAME[t.assignee]}`;
  }

  async mergeTask(t, ctx, dir) {
    const { m, repo } = this;
    const { git } = ctx;
    t.phase = 'merge';
    this.touch();
    await git.commitAll(this.commitMessage(t));
    for (let attempt = 0; ; attempt++) {
      const release = await this.lock(t, [this.mainLock]);
      let r = { ok: true };
      try {
        await this.syncMain();
        const merged = (await repo.try('merge-base', '--is-ancestor', t.branch, 'HEAD')).code === 0;
        if (!merged) r = await repo.merge(t.branch, `병합: ${t.title}`);
        if (!r.ok) await repo.abortMerge();
      } finally {
        release();
      }
      if (r.ok) break;
      if (!r.conflicts.length) throw new HubError(`병합 실패: ${r.message}`);
      if (attempt === 2) throw new HubError(`충돌을 해결하지 못했습니다: ${r.conflicts.join(', ')}`);
      this.event('warn', `다른 작업과 충돌해 담당자가 해결합니다: ${r.conflicts.join(', ')}`, { taskId: t.id, agent: t.assignee });
      const c = await git.merge(m.git.branch, `충돌 해결: ${t.title}`);
      if (c.ok) continue;
      if (!c.conflicts.length) throw new HubError(`병합 실패: ${c.message}`);
      await this.turn({
        agent: t.assignee,
        key: `${t.assignee}:task:${t.id}`,
        context: `작업: ${t.title}\n${t.description}\n${t.result?.summary || ''}`,
        prompt: P.conflict(c.conflicts),
        write: true,
        schema: S.TASK_RESULT,
        cwd: ctx.cwd,
        task: t,
        label: `충돌 해결: ${t.title}`,
      });
      const left = await git.hasConflictMarkers(c.conflicts);
      if (left.length) {
        await git.abortMerge();
        throw new HubError(`충돌 표시가 남아 있습니다: ${left.join(', ')}`);
      }
      await git.commitAll(`충돌 해결: ${t.title}`);
    }
    const release = await this.hub.locks.acquire([`git:${m.git.root}`]);
    try {
      await repo.removeWorktree(dir, t.branch);
      t.base = null;
    } finally {
      release();
    }
  }

  /* ---------- 작업 개입 ---------- */

  retryTask(id, { assignee, model, effort } = {}) {
    const t = this.task(id);
    if (t.status !== 'failed') throw new HubError('실패한 작업만 다시 시도할 수 있습니다.');
    if (assignee && assignee !== t.assignee) {
      if (!this.agents.includes(assignee)) throw new HubError('이 미션에 참여하지 않는 에이전트입니다.');
      Object.assign(t, { assignee, model: null, effort: null });
    }
    if (model !== undefined) t.model = model;
    if (effort !== undefined) t.effort = effort;
    t.status = 'pending';
    this.poke();
  }

  skipTask(id) {
    const t = this.task(id);
    if (!['failed', 'blocked'].includes(t.status)) throw new HubError('실패했거나 막힌 작업만 건너뛸 수 있습니다.');
    t.status = 'skipped';
    this.poke();
  }

  task(id) {
    const t = this.m.tasks.find((x) => x.id === id);
    if (!t) throw new HubError('없는 작업입니다.', 404);
    return t;
  }
}

function missingKeys(schema, data) {
  if (!schema) return [];
  if (!data || typeof data !== 'object') return ['전체'];
  return schema.required.filter((k) => data[k] === undefined || data[k] === null);
}
