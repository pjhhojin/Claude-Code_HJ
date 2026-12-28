import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Connectors } from '../server/connectors.js';
import { Hub } from '../server/hub.js';

export const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'df-test-')));
export const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
export const until = async (fn, what = '조건', ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`시간 초과: ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
};

export const task = (id, assignee, extra = {}) => ({ id, title: id, description: '', assignee, depends_on: [], files: [], tools: [], acceptance: '', ...extra });
export const done = (extra = {}) => ({ status: 'done', summary: 's', handoff: 'h', checks: 'c', question: '', ...extra });

/** 단계별 응답을 테스트가 정해 주는 에이전트. handlers: { task(ctx), review(ctx), ... } */
export class ScriptAgent {
  calls = [];
  running = 0;
  peak = 0;
  constructor(id, plan, handlers = {}) {
    this.id = id;
    this.name = id;
    this.plan = plan;
    this.h = handlers;
  }
  version = async () => '1.0.0';
  update = async () => ({ code: 0 });
  discover = async () => ({ loggedIn: true, plan: '', autoModel: 'm1', models: [{ id: 'm1', resolved: 'm1', name: 'M1', efforts: ['low'] }] });
  async run(ctx) {
    const k = ctx.schema.properties;
    const kind = k.approach ? 'proposal' : k.agree ? 'discuss' : k.tasks ? 'plan' : k.approve ? 'check' : k.verdict ? 'review' : k.ok ? 'verify' : 'task';
    const title = /당신의 작업: (.+)/.exec(ctx.prompt)?.[1];
    if (title) (this.titles ||= {})[ctx.cwd] = title;
    const call = { ...ctx, kind, title: title || this.titles?.[ctx.cwd] };
    this.calls.push(call);
    this.running++;
    this.peak = Math.max(this.peak, this.running);
    try {
      const custom = await this.h[kind]?.(call, this);
      if (ctx.signal.aborted) throw Object.assign(new Error('중단됨'), { name: 'AbortError' });
      const data = custom ?? {
        proposal: { message: 'p', approach: 'a', tasks: [], risks: [] },
        discuss: { message: 'd', agree: true, open_issues: [] },
        plan: { summary: 'S', decisions: [], tasks: this.plan },
        check: { approve: true, message: 'ok', changes: [] },
        review: { verdict: 'approve', message: 'ok', issues: [] },
        verify: { ok: true, summary: 'R', how_to_run: '', checks: [], remaining: [] },
        task: done(),
      }[kind];
      return { data, text: '', sessionId: ctx.sessionId || `${this.id}-${this.calls.length}`, tokens: 1, costUsd: 0 };
    } finally {
      this.running--;
    }
  }
}

export async function setup({ plan, claude = {}, codex = {}, online = true, dir = tmp(), files = { 'a.txt': 'base\n' } }) {
  const game = path.join(dir, 'game');
  if (!fs.existsSync(game)) {
    fs.mkdirSync(game);
    for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(game, f), c);
  }
  const state = { online };
  class Fake extends Connectors {
    async refresh() {
      for (const c of this.list()) this.status[c.id] = { online: state.online, note: '' };
    }
    async serverFor() {
      return { command: 'x', args: [], env: {} };
    }
  }
  const agents = { claude: new ScriptAgent('claude', plan, claude), codex: new ScriptAgent('codex', plan, codex) };
  const hub = new Hub({ dir: path.join(dir, 'data'), agents, connectors: (s) => new Fake(s) });
  hub.store.settings.autoUpdateCli = false;
  await hub.registry.refreshAll();
  const project = hub.store.projects[0] || (await hub.addProject({ path: game, initGit: true }));
  return { hub, agents, project, game, state, dir };
}

export const finished = (m) => until(() => !['running', 'paused'].includes(m.status), `미션 종료 (지금 ${m.status}/${m.stage})`);
