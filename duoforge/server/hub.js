import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeAgent } from './agents/claude.js';
import { CodexAgent } from './agents/codex.js';
import { Auth } from './auth.js';
import { which } from './cli.js';
import { Connectors, detectEngine } from './connectors.js';
import { ACTIVE, createMission, MissionRunner } from './engine.js';
import { Git } from './git.js';
import { LockManager } from './locks.js';
import { AgentRegistry } from './models.js';
import { validatePlan } from './plan.js';
import { Store } from './store.js';
import { HubError, newId } from './util.js';

const oneOf = (v, values, name) => {
  if (!values.includes(v)) throw new HubError(`${name} 값이 올바르지 않습니다.`);
  return v;
};
const int = (v, min, max, name) => {
  if (!Number.isInteger(v) || v < min || v > max) throw new HubError(`${name}은(는) ${min}~${max} 사이여야 합니다.`);
  return v;
};
const EFFORT = /^[a-z]{2,20}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,120}$/;

/** 'message' 이벤트로 화면에 보낼 내용을 내보낸다. */
export class Hub extends EventEmitter {
  constructor({ dir, agents, connectors } = {}) {
    super();
    this.store = new Store(dir);
    const settings = () => this.store.settings;
    this.agents = agents || { claude: new ClaudeAgent(settings), codex: new CodexAgent(settings) };
    this.connectors = connectors?.(this.store) || new Connectors(this.store);
    this.auth = new Auth(this.store);
    this.locks = new LockManager();
    this.registry = new AgentRegistry(this.store, this.agents, { isIdle: () => ![...this.missions.values()].some((m) => ACTIVE.includes(m.status)) });
    this.registry.on('change', () => this.broadcastState());
    this.registry.on('new-models', (e) => this.emit('message', { type: 'toast', level: 'info', text: `${e.name}에 새 모델이 추가되었습니다: ${e.models.join(', ')}` }));
    this.missions = new Map();
    this.runners = new Map();
    this.dirty = new Set();
    for (const m of this.store.loadMissions()) {
      if (ACTIVE.includes(m.status)) {
        // 허브가 꺼지면서 멈춘 미션. 사용자가 '이어서 진행'을 누르면 멈춘 단계부터 다시 돈다.
        Object.assign(m, { status: 'interrupted', requests: [], active: {} });
        m.tasks.forEach((t) => t.status === 'running' && (t.status = 'pending'));
        this.store.saveMission(m);
      }
      this.missions.set(m.id, m);
    }
  }

  start() {
    this.registry.start();
    this.connectors.refresh().then(() => this.broadcastState());
  }

  async stop() {
    this.registry.stop();
    const runs = [...this.runners.values()];
    runs.forEach((r) => r.stop('interrupted'));
    await Promise.race([Promise.allSettled(runs.map((r) => r.done)), new Promise((r) => setTimeout(r, 5000))]);
    this.flush();
  }

  /* ---------- 상태 전파 ---------- */

  touch(m) {
    this.dirty.add(m);
    this.flushTimer ||= setTimeout(() => this.flush(), 120);
  }

  flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
    for (const m of this.dirty) {
      if (!this.missions.has(m.id)) continue;
      this.store.saveMission(m);
      this.emit('message', { type: 'mission', mission: this.missionView(m) });
    }
    this.dirty.clear();
  }

  event(m, event) {
    this.store.appendEvent(m.id, event);
    this.emit('message', { type: 'event', missionId: m.id, event });
    this.touch(m);
  }

  notify(m, text) {
    this.emit('message', { type: 'toast', level: 'attention', missionId: m.id, text });
  }

  broadcastState() {
    this.stateTimer ||= setTimeout(() => {
      this.stateTimer = null;
      this.emit('message', { type: 'state', state: this.state() });
    }, 100);
  }

  missionView({ sessions, ...m }) {
    return m;
  }

  state() {
    const { defaults, lan, autoUpdateCli, claudePath, codexPath, blenderPath, unityPath, port } = this.store.settings;
    return {
      settings: { defaults, lan, autoUpdateCli, claudePath, codexPath, blenderPath, unityPath, port },
      projects: this.store.projects,
      agents: this.registry.view(),
      connectors: this.connectors.list(),
      devices: this.store.devices.map(({ hash, ...d }) => d),
      system: { platform: process.platform, git: !!which('git'), uv: !!which('uvx'), demo: !!this.agents.claude.demo },
    };
  }

  /* ---------- 프로젝트 ---------- */

  project(id) {
    const p = this.store.projects.find((x) => x.id === id);
    if (!p) throw new HubError('없는 프로젝트입니다.', 404);
    return p;
  }

  async addProject({ name, path: dir, create, initGit }) {
    if (!dir || !path.isAbsolute(dir)) throw new HubError('프로젝트 폴더의 전체 경로가 필요합니다.');
    dir = path.resolve(dir);
    if (this.store.projects.some((p) => p.path === dir)) throw new HubError('이미 등록된 폴더입니다.');
    // 등록하면 폴더 전체를 git에 저장하므로 드라이브나 사용자 폴더를 통째로 받지 않는다
    const toHome = path.relative(dir, os.homedir());
    if (path.parse(dir).root === dir || !(toHome.startsWith('..') || path.isAbsolute(toHome))) {
      throw new HubError('드라이브나 사용자 폴더 전체는 프로젝트로 쓸 수 없습니다. 게임 폴더를 고르거나 새 폴더 이름을 적어 주세요.');
    }
    if (!fs.existsSync(dir)) {
      if (!create) throw new HubError('폴더가 없습니다.');
      fs.mkdirSync(dir, { recursive: true });
    } else if (!fs.statSync(dir).isDirectory()) throw new HubError('폴더가 아닙니다.');
    if (!which('git')) throw new HubError('git이 필요합니다. 먼저 설치해 주세요: https://git-scm.com');
    const engine = detectEngine(dir);
    const git = new Git(dir);
    const st = await git.status();
    if (!st.repo || !st.hasCommit) {
      if (!initGit) throw new HubError('git으로 관리되지 않는 폴더입니다. 병렬 작업과 되돌리기를 위해 git 저장소로 만들어야 합니다.', 409);
      await git.init(engine);
    }
    const p = { id: newId('p'), name: String(name || path.basename(dir)).slice(0, 80), path: dir, engine, createdAt: Date.now() };
    this.store.projects.push(p);
    this.store.save('projects');
    this.broadcastState();
    return p;
  }

  removeProject(id) {
    if (this.activeMission(id)) throw new HubError('진행 중인 미션이 있습니다.', 409);
    this.store.projects = this.store.projects.filter((p) => p.id !== id);
    this.store.save('projects');
    this.broadcastState();
  }

  async projectStatus(id) {
    const p = this.project(id);
    if (!fs.existsSync(p.path)) return { missing: true };
    const engine = detectEngine(p.path);
    if (engine !== p.engine && engine !== 'other') {
      p.engine = engine;
      this.store.save('projects');
      this.broadcastState();
    }
    return { ...(await new Git(p.path).status()), unityBridge: engine === 'unity' ? this.connectors.hasUnityBridge(p) : null };
  }

  /* ---------- 미션 ---------- */

  mission(id) {
    const m = this.missions.get(id);
    if (!m) throw new HubError('없는 미션입니다.', 404);
    return m;
  }

  runner(id) {
    const r = this.runners.get(this.mission(id).id);
    if (!r) throw new HubError('진행 중인 미션이 아닙니다.', 409);
    return r;
  }

  activeMission(projectId) {
    return [...this.missions.values()].find((m) => m.projectId === projectId && ACTIVE.includes(m.status));
  }

  agentConfig(input = {}) {
    const out = {};
    for (const id of ['claude', 'codex']) {
      const a = { ...this.store.settings.defaults.agents[id], ...input[id] };
      if (!MODEL.test(a.model)) throw new HubError('모델 이름이 올바르지 않습니다.');
      if (!EFFORT.test(a.effort)) throw new HubError('추론 강도 값이 올바르지 않습니다.');
      out[id] = { enabled: !!a.enabled, model: a.model, effort: a.effort };
    }
    if (!out.claude.enabled && !out.codex.enabled) throw new HubError('에이전트를 하나 이상 참여시켜 주세요.');
    return out;
  }

  missionConfig(c = {}) {
    const d = { ...this.store.settings.defaults, ...c };
    return {
      agents: this.agentConfig(c.agents),
      lead: oneOf(d.lead, ['claude', 'codex'], '진행 담당'),
      rounds: int(d.rounds, 0, 5, '논의 횟수'),
      reviewRounds: int(d.reviewRounds, 0, 3, '검토 횟수'),
      concurrency: int(d.concurrency, 1, 12, '동시 작업 수'),
      autoApprove: !!d.autoApprove,
      permission: oneOf(d.permission, ['ask', 'auto', 'full'], '권한'),
    };
  }

  checkAgents(config) {
    for (const [id, a] of Object.entries(config.agents)) {
      if (!a.enabled) continue;
      const i = this.registry.info[id];
      if (i.state === 'missing') throw new HubError(`${i.name}이(가) 설치되어 있지 않습니다. 설정에서 확인해 주세요.`);
      if (i.state === 'login') throw new HubError(`${i.name} 로그인이 필요합니다. PC의 터미널에서 로그인해 주세요.`);
    }
  }

  createMission({ projectId, prompt, config = {}, parentId }) {
    const project = this.project(projectId);
    if (!fs.existsSync(project.path)) throw new HubError('프로젝트 폴더를 찾을 수 없습니다.');
    if (!prompt?.trim()) throw new HubError('지시 내용을 적어 주세요.');
    if (this.activeMission(projectId)) throw new HubError('이 프로젝트에서 이미 진행 중인 미션이 있습니다. 추가 지시로 보내거나 끝난 뒤에 시작해 주세요.', 409);
    const known = this.connectors.list().filter((c) => c.enabled).map((c) => c.id);
    const full = {
      ...this.missionConfig(config),
      connectors: (config.connectors || known).filter((c) => known.includes(c)),
      onDirty: config.onDirty === 'commit' ? 'commit' : 'ask',
    };
    this.checkAgents(full);
    const m = createMission({ project, prompt, config: full, parent: parentId && this.mission(parentId) });
    this.missions.set(m.id, m);
    this.run(m);
    return this.missionView(m);
  }

  run(m) {
    const r = new MissionRunner(this, m);
    this.runners.set(m.id, r);
    r.done = r.start().finally(() => this.runners.delete(m.id));
  }

  resumeMission(id, { agents } = {}) {
    const m = this.mission(id);
    if (ACTIVE.includes(m.status)) throw new HubError('이미 진행 중입니다.', 409);
    if (m.status === 'done' || m.git?.outcome) throw new HubError('이미 마친 미션입니다.', 409);
    if (this.activeMission(m.projectId)) throw new HubError('같은 프로젝트에서 다른 미션이 진행 중입니다.', 409);
    if (agents) {
      const next = this.agentConfig(agents);
      // 계획이 정해진 뒤에 한쪽을 빼면 그 에이전트가 맡은 작업을 남은 쪽으로 옮긴다.
      const on = ['claude', 'codex'].filter((a) => next[a].enabled);
      m.config.agents = next;
      for (const t of m.tasks) if (t.status !== 'done' && !on.includes(t.assignee)) Object.assign(t, { assignee: on[0], model: null, effort: null });
    }
    this.checkAgents(m.config);
    this.run(m);
  }

  /** 계획 승인. edits로 담당·모델·내용을 바꾸거나 작업을 뺄 수 있다. */
  approvePlan(id, { edits = [] } = {}) {
    const r = this.runner(id);
    const { m } = r;
    const req = m.requests.find((x) => x.kind === 'plan');
    if (!req) throw new HubError('승인을 기다리는 계획이 없습니다.', 409);
    const byId = Object.fromEntries(edits.map((e) => [e.id, e]));
    const removed = new Set(edits.filter((e) => e.remove).map((e) => e.id));
    const tasks = m.tasks
      .filter((t) => !removed.has(t.id))
      .map((t) => {
        const e = byId[t.id] || {};
        const pick = (k, max) => (typeof e[k] === 'string' ? e[k].slice(0, max) : t[k]);
        if (e.model && !MODEL.test(e.model)) throw new HubError('모델 이름이 올바르지 않습니다.');
        if (e.effort && !EFFORT.test(e.effort)) throw new HubError('추론 강도 값이 올바르지 않습니다.');
        return {
          ...t,
          title: pick('title', 200),
          description: pick('description', 20000),
          assignee: pick('assignee', 20),
          model: e.model !== undefined ? e.model || null : t.model,
          effort: e.effort !== undefined ? e.effort || null : t.effort,
          dependsOn: t.dependsOn.filter((d) => !removed.has(d)),
        };
      });
    const errors = validatePlan({ tasks: tasks.map((t) => ({ ...t, depends_on: t.dependsOn })) }, { agents: r.agents, connectors: m.config.connectors });
    if (errors.length) throw new HubError(errors.join(' '));
    m.tasks = tasks;
    r.respond(req.id, { decision: 'approve' });
  }

  respond(id, reqId, { decision, message = '' }) {
    const r = this.runner(id);
    const req = r.m.requests.find((x) => x.id === reqId);
    if (!req) throw new HubError('이미 처리된 요청입니다.', 409);
    message = String(message).trim();
    if (req.kind === 'approval') oneOf(decision, ['allow', 'deny', ...(req.canRemember ? ['allow_session'] : [])], '응답');
    if (req.kind === 'choice') oneOf(decision, req.options.map((o) => o.id), '응답');
    if (req.kind === 'question' && !message) throw new HubError('답을 적어 주세요.');
    if (req.kind === 'plan') {
      oneOf(decision, ['revise'], '응답'); // 승인은 approvePlan으로만 한다
      if (!message) throw new HubError('어떻게 고칠지 적어 주세요.');
    }
    r.respond(reqId, { decision, message });
  }

  /** 미션 결과를 원래 브랜치에 합치거나(apply) 원래 브랜치로 돌아간다(discard). 미션 브랜치는 지우지 않는다. */
  async finishMission(id, outcome) {
    oneOf(outcome, ['apply', 'discard'], '처리 방법');
    const m = this.mission(id);
    if (ACTIVE.includes(m.status)) throw new HubError('먼저 미션을 멈춰 주세요.', 409);
    if (this.activeMission(m.projectId)) throw new HubError('같은 프로젝트에서 다른 미션이 진행 중입니다.', 409);
    if (!m.git || m.git.outcome) throw new HubError('처리할 변경이 없습니다.', 409);
    const git = new Git(m.git.root);
    const release = await this.locks.acquire([`workspace:${this.project(m.projectId).path}`]);
    try {
      const st = await git.status();
      if (st.dirtyCount) {
        if (st.branch !== m.git.branch) throw new HubError(`프로젝트가 ${st.branch} 브랜치에 있고 저장하지 않은 변경이 있습니다. 정리한 뒤 다시 시도해 주세요.`, 409);
        await git.commitAll('DuoForge: 마무리 전 변경 저장');
      }
      await git.git('checkout', m.git.base);
      if (outcome === 'apply') {
        const r = await git.merge(m.git.branch, `DuoForge: ${m.title}`);
        if (!r.ok) {
          await git.abortMerge();
          await git.git('checkout', m.git.branch);
          throw new HubError(`${m.git.base}에 합치는 중 충돌이 났습니다: ${r.conflicts.join(', ') || r.message}`, 409);
        }
      }
      await this.#cleanWorktrees(m);
      m.git.outcome = outcome === 'apply' ? 'applied' : 'discarded';
      if (m.status !== 'done') m.status = 'cancelled';
      this.touch(m);
    } finally {
      release();
    }
  }

  async #cleanWorktrees(m) {
    const git = new Git(m.git.root);
    for (const t of m.tasks) if (t.branch) await git.removeWorktree(path.join(this.store.worktreeRoot(m.id), t.id), t.branch);
    fs.rmSync(this.store.worktreeRoot(m.id), { recursive: true, force: true });
  }

  async deleteMission(id) {
    const m = this.mission(id);
    if (ACTIVE.includes(m.status)) throw new HubError('먼저 미션을 멈춰 주세요.', 409);
    if (m.git && !m.git.outcome) throw new HubError('먼저 결과를 반영하거나 되돌려 주세요.', 409);
    this.missions.delete(id);
    this.store.deleteMission(id);
    this.emit('message', { type: 'mission-deleted', id });
  }

  saveDiff(m, t, diff) {
    const f = this.store.file('missions', m.id, 'diffs', `${t.id}.diff`);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, diff);
  }

  readDiff(id, taskId) {
    const m = this.mission(id);
    if (!m.tasks.some((t) => t.id === taskId)) throw new HubError('없는 작업입니다.', 404);
    try {
      return fs.readFileSync(this.store.file('missions', m.id, 'diffs', `${taskId}.diff`), 'utf8');
    } catch {
      return '';
    }
  }

  /** 미션 브랜치에 합쳐진 이미지. 휴대폰에서 렌더 결과를 볼 때 쓴다. */
  async readImage(id, file) {
    const m = this.mission(id);
    const type = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }[path.extname(file).slice(1).toLowerCase()];
    if (!m.git || !type) throw new HubError('볼 수 없는 파일입니다.', 404);
    const data = await new Git(m.git.root).blob(m.git.branch, file);
    if (!data) throw new HubError('아직 합쳐지지 않은 파일입니다.', 404);
    return { type, data };
  }

  /* ---------- 설정 ---------- */

  updateSettings(patch) {
    const s = this.store.settings;
    for (const k of ['lan', 'autoUpdateCli']) if (typeof patch[k] === 'boolean') s[k] = patch[k];
    for (const k of ['claudePath', 'codexPath', 'blenderPath', 'unityPath']) {
      if (typeof patch[k] !== 'string') continue;
      const v = patch[k].trim();
      if (v && !(path.isAbsolute(v) && fs.existsSync(v))) throw new HubError(`파일을 찾을 수 없습니다: ${v}`);
      s[k] = v;
    }
    if (patch.defaults) s.defaults = this.missionConfig(patch.defaults);
    this.store.save('settings');
    if (patch.claudePath !== undefined) this.registry.refresh('claude');
    if (patch.codexPath !== undefined) this.registry.refresh('codex');
    this.emit('settings');
    this.broadcastState();
  }
}
