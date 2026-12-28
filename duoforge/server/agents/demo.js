import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Connectors } from '../connectors.js';
import { sleep } from '../util.js';

const MODELS = {
  claude: [
    { id: 'demo-large', resolved: 'demo-large', name: '데모 대형 모델', description: '화면 체험용', efforts: ['low', 'medium', 'high'], alias: false, supportsAuto: true },
    { id: 'demo-small', resolved: 'demo-small', name: '데모 소형 모델', description: '화면 체험용', efforts: [], alias: false, supportsAuto: true },
  ],
};
MODELS.codex = MODELS.claude.map((m) => ({ ...m, efforts: ['low', 'high', 'max'] }));

const PLAN = {
  summary: '먼저 공통 규격을 정하고, 플레이어·적·스테이지를 동시에 만든 뒤 한 화면으로 합칩니다. (데모 계획)',
  decisions: ['공통 규격을 먼저 확정해 병렬 작업의 충돌을 막습니다.', '모델링은 Blender가 한 대뿐이라 순서대로 진행합니다.'],
  tasks: [
    { id: 'spec', title: '공통 규격 정의', assignee: 'claude', depends_on: [], files: ['src/spec.js'], tools: [] },
    { id: 'player', title: '플레이어 이동과 점프', assignee: 'claude', depends_on: ['spec'], files: ['src/player.js'], tools: [] },
    { id: 'enemy', title: '적 AI와 순찰', assignee: 'codex', depends_on: ['spec'], files: ['src/enemy.js'], tools: [] },
    { id: 'model', title: '캐릭터 모델링', assignee: 'codex', depends_on: ['spec'], files: ['assets/hero.txt'], tools: ['blender'] },
    { id: 'props', title: '배경 소품 모델링', assignee: 'claude', depends_on: ['spec'], files: ['assets/props.txt'], tools: ['blender'] },
    { id: 'stage', title: '스테이지 조립', assignee: 'claude', depends_on: ['player', 'enemy', 'model', 'props'], files: ['src/stage.js'], tools: [] },
  ].map((t) => ({ ...t, description: `${t.title} 작업을 진행합니다. (데모)`, acceptance: '파일이 만들어질 것' })),
};

/** 실제 에이전트와 같은 인터페이스로 정해진 답을 내는 체험용 에이전트 */
export class DemoAgent {
  demo = true;

  constructor(id, name, { speed = 1 } = {}) {
    this.id = id;
    this.name = name;
    this.speed = speed;
    this.n = 0;
  }

  version = async () => '1.0.0';
  update = async () => ({ code: 0, stdout: '', stderr: '' });
  discover = async () => ({ loggedIn: true, plan: '데모', autoModel: 'demo-large', models: MODELS[this.id] });

  async run({ cwd, prompt, schema, write, signal, onEvent, sessionId }) {
    const wait = async (ms) => {
      await sleep(ms * this.speed);
      if (signal.aborted) throw Object.assign(new Error('중단됨'), { name: 'AbortError' });
    };
    const has = (k) => k in schema.properties;
    const claude = this.id === 'claude';
    let data;
    onEvent({ type: 'read', text: 'README.md' });
    await wait(700 + (claude ? 0 : 500));
    if (has('suggested_agent') || has('approach')) {
      data = {
        message: claude
          ? '이동·적·스테이지를 독립 모듈로 나누면 동시에 만들 수 있습니다. 다만 좌표계와 충돌 규격이 어긋나면 합칠 때 문제가 되니 규격부터 정하는 게 좋겠습니다.'
          : '모델링과 코드를 분리해 바로 병렬로 시작하는 안을 제안합니다. Blender는 한 번에 한 작업만 쓸 수 있으니 모델링은 순서대로 넣겠습니다.',
        approach: '모듈 분리',
        tasks: PLAN.tasks.map((t) => ({ title: t.title, detail: t.description, suggested_agent: t.assignee, can_run_parallel: true })),
        risks: ['규격 불일치'],
      };
    } else if (has('agree')) {
      const second = this.n++ > 0;
      data = claude
        ? { message: second ? '그럼 이대로 계획을 쓰겠습니다.' : '모델링을 따로 떼는 데 동의합니다. 규격은 좌표계와 충돌 크기만 정해 맨 앞에 두고, 나머지를 한꺼번에 시작합시다.', agree: true, open_issues: [] }
        : { message: second ? '좋습니다. 규격을 먼저 두는 안으로 시작하겠습니다.' : '규격을 먼저 정하면 시작이 늦어지지 않을까요? 범위를 좌표계와 충돌 크기로만 좁힌다면 찬성합니다.', agree: second, open_issues: second ? [] : ['규격 작업의 범위'] };
    } else if (has('tasks')) data = PLAN;
    else if (has('approve')) data = { approve: true, message: '파일이 겹치지 않고 선행 관계도 맞습니다. 시작하시죠.', changes: [] };
    else if (has('verdict')) data = { verdict: 'approve', message: '완료 기준을 충족합니다. 규격과도 맞습니다.', issues: [] };
    else if (has('ok')) {
      onEvent({ type: 'command', text: '통합 실행 확인' });
      await wait(1500);
      data = { ok: true, summary: '플레이어, 적, 스테이지가 한 화면에 합쳐졌습니다. (데모 결과이며 실제 게임은 만들어지지 않았습니다)', how_to_run: '실제 미션에서는 여기에 실행 방법이 표시됩니다.', checks: [{ name: '파일 구성', result: 'pass', detail: '모든 파일이 있습니다.' }, { name: '실기기 테스트', result: 'not_run', detail: '데모라서 생략했습니다.' }], remaining: ['효과음 추가'] };
    } else {
      const files = /담당 파일: (.+)/.exec(prompt)?.[1].split(', ') || [];
      onEvent({ type: 'text', text: '작업 폴더를 확인하고 구현을 시작하겠습니다.' });
      for (const f of files.filter((x) => write && !x.includes('..') && !path.isAbsolute(x) && x !== '지정되지 않음')) {
        await wait(1500 + Math.random() * 1500);
        fs.mkdirSync(path.join(cwd, path.dirname(f)), { recursive: true });
        fs.writeFileSync(path.join(cwd, f), `// DuoForge 데모가 만든 파일입니다: ${f}\n`);
        onEvent({ type: 'file', text: f });
      }
      onEvent({ type: 'command', text: '동작 확인' });
      await wait(1000);
      data = { status: 'done', summary: `${files.join(', ')}을(를) 만들었습니다.`, handoff: '공개 함수는 파일 맨 위에 있습니다.', checks: '파일 생성 확인', question: '' };
    }
    return { text: '', data, sessionId: sessionId || `demo-${this.id}-${Math.random().toString(36).slice(2)}`, tokens: 1200, costUsd: null };
  }
}

class DemoConnectors extends Connectors {
  async refresh() {
    for (const c of this.list()) this.status[c.id] = { online: true, note: '데모 연결', server: 'ok', tools: [], checkedAt: Date.now() };
  }
  async test(id) {
    await this.refresh();
    return this.status[id];
  }
  async launch() {}
}

/** 데모는 실제 데이터 폴더를 건드리지 않고 임시 폴더에서 돈다. */
export async function demoParts(dir, opts) {
  dir ||= fs.mkdtempSync(path.join(os.tmpdir(), 'duoforge-demo-'));
  return {
    dir,
    agents: { claude: new DemoAgent('claude', 'Claude Code', opts), codex: new DemoAgent('codex', 'Codex', opts) },
    connectors: (store) => new DemoConnectors(store),
    async setup(hub) {
      if (!hub.store.projects.length) await hub.addProject({ name: '데모 플랫포머', path: path.join(dir, 'demo-game'), create: true, initGit: true });
    },
  };
}
