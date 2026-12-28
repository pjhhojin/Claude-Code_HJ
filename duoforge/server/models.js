import { EventEmitter } from 'node:events';
import { clip, HubError } from './util.js';

const REFRESH_MS = 60 * 60 * 1000;

const newer = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

/**
 * 에이전트별 설치·로그인·버전·모델 목록.
 * 모델 목록은 각 CLI에 직접 물어보므로, 새 모델이 나오면 CLI 업데이트만으로 목록에 나타난다.
 */
export class AgentRegistry extends EventEmitter {
  constructor(store, agents, { isIdle }) {
    super();
    this.store = store;
    this.agents = agents;
    this.isIdle = isIdle;
    this.info = {};
    for (const id of Object.keys(agents)) {
      const c = store.models[id] || {};
      this.info[id] = { id, name: agents[id].name, state: 'checking', version: null, latest: null, loggedIn: false, plan: '', models: c.models || [], autoModel: c.autoModel || '', knownIds: c.knownIds, usage: null, error: null, updating: false, checkedAt: c.checkedAt || 0 };
    }
  }

  start() {
    this.refreshAll().then(() => this.autoUpdate());
    this.timer = setInterval(() => this.refreshAll().then(() => this.autoUpdate()), REFRESH_MS);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
  }

  refreshAll() {
    return Promise.all(Object.keys(this.agents).map((id) => this.refresh(id)));
  }

  async refresh(id) {
    const agent = this.agents[id];
    const info = this.info[id];
    info.version = await agent.version();
    if (!info.version) {
      Object.assign(info, { state: 'missing', loggedIn: false, error: null });
      this.emit('change');
      return info;
    }
    await Promise.all([
      this.#latest(agent).then((v) => (info.latest = v || info.latest)),
      agent.discover().then(
        (d) => {
          // 처음 조회한 목록은 기준선이고, 그 뒤에 새로 보이는 모델만 NEW로 표시한다.
          const known = info.knownIds || d.models.map((m) => m.resolved);
          const at = Date.now();
          const prevNew = Object.fromEntries(info.models.filter((m) => m.newSince).map((m) => [m.resolved, m.newSince]));
          const models = d.models.map((m) => {
            const since = known.includes(m.resolved) ? prevNew[m.resolved] : at;
            return since && at - since < 14 * 864e5 ? { ...m, newSince: since } : m;
          });
          const fresh = d.models.filter((m) => !known.includes(m.resolved));
          Object.assign(info, {
            state: d.loggedIn ? 'ready' : 'login',
            loggedIn: d.loggedIn,
            plan: d.plan,
            autoModel: d.autoModel,
            models,
            knownIds: [...new Set([...known, ...d.models.map((m) => m.resolved)])],
            error: null,
            checkedAt: at,
            ...(d.usage && { usage: d.usage }),
          });
          this.store.models[id] = { models, autoModel: d.autoModel, knownIds: info.knownIds, checkedAt: at };
          this.store.save('models');
          if (fresh.length) this.emit('new-models', { agent: id, name: agent.name, models: fresh.map((m) => m.name) });
        },
        (e) => Object.assign(info, { state: 'error', error: clip(e.message, 300) }),
      ),
    ]);
    this.emit('change');
    return info;
  }

  async #latest(agent) {
    if (!agent.npmPackage) return null;
    try {
      const r = await fetch(`https://registry.npmjs.org/${agent.npmPackage}/latest`, { signal: AbortSignal.timeout(10000) });
      return r.ok ? (await r.json()).version : null;
    } catch {
      return null; // 오프라인이면 최신 버전 표시만 생략
    }
  }

  outdated(id) {
    const { version, latest } = this.info[id];
    return !!version && !!latest && newer(latest, version);
  }

  async update(id) {
    const info = this.info[id];
    if (!info) throw new HubError('알 수 없는 에이전트입니다.', 404);
    if (info.updating) throw new HubError('이미 업데이트하는 중입니다.', 409);
    if (!this.isIdle()) throw new HubError('작업 중인 미션이 끝난 뒤에 업데이트할 수 있습니다.', 409);
    if (!info.version) throw new HubError(`${info.name}이(가) 설치되어 있지 않습니다.`);
    info.updating = true;
    this.emit('change');
    try {
      const r = await this.agents[id].update();
      if (r.code !== 0) throw new HubError(`업데이트 실패: ${clip((r.stderr || r.stdout).trim().slice(-400), 400)}`, 500);
    } finally {
      info.updating = false;
      await this.refresh(id);
    }
    return info;
  }

  async autoUpdate() {
    if (!this.store.settings.autoUpdateCli) return;
    for (const id of Object.keys(this.agents)) {
      if (this.outdated(id) && this.isIdle()) await this.update(id).catch((e) => (this.info[id].error = e.message));
    }
    this.emit('change');
  }

  setUsage(id, usage) {
    if (!usage?.windows?.length) return;
    this.info[id].usage = usage;
    this.emit('change');
  }

  modelInfo(id, model) {
    const { models, autoModel } = this.info[id];
    return models.find((m) => m.id === model) || models.find((m) => m.resolved === (model === 'auto' ? autoModel : model));
  }

  view() {
    return Object.fromEntries(
      Object.entries(this.info).map(([id, { knownIds, ...i }]) => [id, { ...i, outdated: this.outdated(id) }]),
    );
  }
}
