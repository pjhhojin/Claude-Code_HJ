import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJson, writeJson } from './util.js';

export const DEFAULT_SETTINGS = {
  port: 4870,
  lan: false, // 켜면 같은 네트워크의 휴대폰에서 접속할 수 있다
  autoUpdateCli: true, // 진행 중인 미션이 없을 때 CLI를 자동 업데이트
  claudePath: '',
  codexPath: '',
  blenderPath: '',
  unityPath: '',
  defaults: {
    agents: {
      claude: { enabled: true, model: 'auto', effort: 'auto' },
      codex: { enabled: true, model: 'auto', effort: 'auto' },
    },
    lead: 'claude',
    rounds: 2, // 논의 최대 횟수
    reviewRounds: 1, // 교차 검토 후 수정 최대 횟수 (0이면 검토 생략)
    concurrency: 4,
    autoApprove: false, // true면 계획 승인 없이 바로 제작
    permission: 'auto', // ask | auto | full
  },
};

export class Store {
  constructor(dir) {
    this.dir = dir || process.env.DUOFORGE_HOME || path.join(os.homedir(), '.duoforge');
    fs.mkdirSync(path.join(this.dir, 'missions'), { recursive: true, mode: 0o700 });
    const saved = readJson(this.file('settings.json'), {});
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...saved,
      defaults: {
        ...DEFAULT_SETTINGS.defaults,
        ...saved.defaults,
        agents: { ...DEFAULT_SETTINGS.defaults.agents, ...saved.defaults?.agents },
      },
    };
    this.projects = readJson(this.file('projects.json'), []);
    this.devices = readJson(this.file('devices.json'), []);
    this.connectors = readJson(this.file('connectors.json'), { overrides: {}, custom: [] });
    this.models = readJson(this.file('models.json'), {});
  }

  file(...p) {
    return path.join(this.dir, ...p);
  }

  save(key) {
    writeJson(this.file(`${key}.json`), this[key]);
  }

  worktreeRoot(missionId) {
    return this.file('worktrees', missionId);
  }

  loadMissions() {
    const root = this.file('missions');
    return fs
      .readdirSync(root)
      .map((id) => readJson(path.join(root, id, 'state.json'), null))
      .filter(Boolean);
  }

  saveMission(m) {
    writeJson(this.file('missions', m.id, 'state.json'), m);
  }

  deleteMission(id) {
    fs.rmSync(this.file('missions', id), { recursive: true, force: true });
  }

  appendEvent(missionId, event) {
    const f = this.file('missions', missionId, 'events.jsonl');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, JSON.stringify(event) + '\n', { mode: 0o600 });
  }

  readEvents(missionId, { after = 0, limit = 500 } = {}) {
    let raw;
    try {
      raw = fs.readFileSync(this.file('missions', missionId, 'events.jsonl'), 'utf8');
    } catch {
      return [];
    }
    const out = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      try {
        const e = JSON.parse(line);
        if (e.seq > after) out.push(e);
      } catch {
        // 쓰는 도중 꺼진 마지막 줄은 건너뛴다
      }
    }
    return out.slice(-limit);
  }
}
