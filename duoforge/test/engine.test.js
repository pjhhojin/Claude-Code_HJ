import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { done, finished, git, setup, task, until } from './helpers.js';

const write = (c, f, text) => fs.writeFileSync(path.join(c.cwd, f), text);
const start = (hub, project, config = {}) => {
  const { id } = hub.createMission({ projectId: project.id, prompt: '게임을 만들어 줘', config: { autoApprove: true, ...config } });
  return hub.mission(id);
};

test('전체 흐름: 독립 작업은 병렬로, 후속 작업은 선행 결과를 보고 시작한다', async () => {
  let seen;
  let release;
  const both = new Promise((r) => (release = r));
  let started = 0;
  const handler = async (c) => {
    if (c.title === 'join') seen = fs.readdirSync(c.cwd).sort();
    else {
      if (++started === 2) release(); // 둘이 동시에 돌아야만 풀린다
      await both;
    }
    write(c, `${c.title}.txt`, c.title);
  };
  const plan = [task('one', 'claude'), task('two', 'codex'), task('join', 'claude', { depends_on: ['one', 'two'] })];
  const { hub, project, game, agents } = await setup({ plan, claude: { task: handler }, codex: { task: handler } });
  const base = git(game, 'rev-parse', 'main');
  const m = start(hub, project);
  await finished(m);
  assert.equal(m.status, 'done', m.error);
  assert.deepEqual(seen.filter((f) => f.endsWith('.txt')), ['a.txt', 'one.txt', 'two.txt']);
  assert.equal(git(game, 'rev-parse', 'main'), base, '반영 전에는 원래 브랜치가 그대로다');
  assert.equal(git(game, 'symbolic-ref', '--short', 'HEAD'), `duoforge/${m.id}`);
  assert.equal(git(game, 'worktree', 'list').split('\n').length, 1, '작업 폴더가 정리된다');
  // 검토는 상대가, 읽기 전용으로 한다
  const reviews = agents.codex.calls.filter((c) => c.kind === 'review');
  assert.equal(reviews.length, 2);
  assert.ok(reviews.every((c) => !c.write));
  assert.ok([...agents.claude.calls, ...agents.codex.calls].filter((c) => ['proposal', 'discuss', 'plan', 'check'].includes(c.kind)).every((c) => !c.write));
  await hub.finishMission(m.id, 'apply');
  assert.equal(git(game, 'symbolic-ref', '--short', 'HEAD'), 'main');
  assert.ok(fs.existsSync(path.join(game, 'join.txt')));
});

test('같은 파일을 고쳐 충돌하면 담당자가 해결한 뒤 합친다', async () => {
  let release;
  const both = new Promise((r) => (release = r));
  let n = 0;
  const handler = async (c) => {
    if (c.prompt.includes('충돌했습니다')) return write(c, 'a.txt', 'one+two\n'), done();
    if (++n === 2) release();
    await both;
    write(c, 'a.txt', `${c.title}\n`);
  };
  const { hub, project, game } = await setup({ plan: [task('one', 'claude'), task('two', 'codex')], claude: { task: handler }, codex: { task: handler } });
  const m = start(hub, project, { reviewRounds: 0 });
  await finished(m);
  assert.equal(m.status, 'done', m.error);
  assert.equal(fs.readFileSync(path.join(game, 'a.txt'), 'utf8'), 'one+two\n');
});

test('검토에서 지적하면 고치고 다시 검토받는다', async () => {
  let n = 0;
  const { hub, project, agents } = await setup({
    plan: [task('one', 'claude')],
    claude: { task: (c) => write(c, 'x.txt', String(Math.random())) },
    codex: { review: () => (++n === 1 ? { verdict: 'request_changes', message: 'm', issues: [{ severity: 'major', file: 'x.txt', detail: '버그' }] } : null) },
  });
  const m = start(hub, project);
  await finished(m);
  assert.equal(m.status, 'done', m.error);
  assert.deepEqual(m.tasks[0].reviews.map((r) => r.verdict), ['request_changes', 'approve']);
  const fix = agents.claude.calls.filter((c) => c.kind === 'task')[1];
  assert.match(fix.prompt, /버그/);
  assert.ok(fix.sessionId, '같은 대화를 이어서 고친다');
  assert.deepEqual(m.tasks[0].unresolved, []);
});

test('실패한 작업은 뒤 작업을 막고, 상대에게 넘겨 다시 시도할 수 있다', async () => {
  const { hub, project, agents } = await setup({
    plan: [task('one', 'claude'), task('two', 'codex', { depends_on: ['one'] })],
    claude: { task: () => { throw new Error('사용량 한도 초과'); } },
    codex: { task: (c) => write(c, `${c.title}.txt`, 'x') },
  });
  const m = start(hub, project, { reviewRounds: 0 });
  await until(() => m.tasks[0]?.status === 'failed' && m.tasks[1].status === 'blocked');
  assert.match(m.tasks[0].error, /한도/);
  hub.runner(m.id).retryTask('one', { assignee: 'codex' });
  await finished(m);
  assert.equal(m.status, 'done', m.error);
  assert.equal(agents.codex.calls.filter((c) => c.kind === 'task').length, 2);
});

test('에디터 도구를 쓰는 작업은 한 번에 하나씩, Unity 작업은 실제 폴더에서 돈다', async () => {
  let now = 0;
  let peak = 0;
  const cwds = {};
  const handler = async (c) => {
    peak = Math.max(peak, ++now);
    cwds[c.title] = c.cwd;
    assert.deepEqual(Object.keys(c.servers), [c.title.startsWith('u') ? 'unity' : 'blender']);
    await new Promise((r) => setTimeout(r, 40));
    write(c, `${c.title}.txt`, 'x');
    now--;
  };
  const plan = [task('b1', 'claude', { tools: ['blender'] }), task('b2', 'codex', { tools: ['blender'] })];
  const a = await setup({ plan, claude: { task: handler }, codex: { task: handler } });
  const m = start(a.hub, a.project, { reviewRounds: 0 });
  await finished(m);
  assert.equal(m.status, 'done', m.error);
  assert.equal(peak, 1);
  assert.notEqual(cwds.b1, a.game);

  const b = await setup({ plan: [task('u1', 'claude', { tools: ['unity'] })], claude: { task: handler } });
  const m2 = start(b.hub, b.project, { reviewRounds: 0 });
  await finished(m2);
  assert.equal(m2.status, 'done', m2.error);
  assert.equal(cwds.u1, b.game);
});

test('도구가 꺼져 있으면 사용자에게 묻는다', async () => {
  const { hub, project, state } = await setup({ plan: [task('b1', 'claude', { tools: ['blender'] })], online: false });
  const m = start(hub, project);
  const q = await until(() => m.requests.find((r) => r.kind === 'choice'));
  state.online = true;
  hub.respond(m.id, q.id, { decision: 'recheck' });
  await finished(m);
  assert.equal(m.status, 'done', m.error);
});

test('작업 중 질문과 권한 요청이 사용자에게 갔다가 답과 함께 돌아온다', async () => {
  let approval;
  const { hub, project, agents } = await setup({
    plan: [task('one', 'claude')],
    claude: {
      task: async (c) => {
        if (c.prompt.includes('사용자의 답변')) return done();
        approval = await c.onApproval({ title: '명령 실행', detail: 'rm x', canRemember: false });
        return done({ status: 'blocked', question: '2D인가요 3D인가요?' });
      },
    },
  });
  const m = start(hub, project);
  const a = await until(() => m.requests.find((r) => r.kind === 'approval'));
  assert.throws(() => hub.respond(m.id, a.id, { decision: 'allow_session' }), /올바르지/);
  hub.respond(m.id, a.id, { decision: 'deny', message: '안 돼' });
  const q = await until(() => m.requests.find((r) => r.kind === 'question'));
  assert.equal(q.title, '2D인가요 3D인가요?');
  hub.respond(m.id, q.id, { message: '2D' });
  await finished(m);
  assert.deepEqual(approval, { decision: 'deny', message: '안 돼' });
  assert.match(agents.claude.calls.filter((c) => c.kind === 'task')[1].prompt, /2D/);
});

test('계획 승인 전에는 멈춰 있고, 담당·모델을 바꾸거나 다시 짜게 할 수 있다', async () => {
  const { hub, project, agents } = await setup({ plan: [task('one', 'claude'), task('two', 'claude', { depends_on: ['one'] })] });
  const m = start(hub, project, { autoApprove: false });
  const q = await until(() => m.requests.find((r) => r.kind === 'plan'));
  assert.equal(m.git, null, '승인 전에는 프로젝트를 건드리지 않는다');
  hub.respond(m.id, q.id, { decision: 'revise', message: '더 작게' });
  await until(() => m.requests.some((r) => r.kind === 'plan' && r.id !== q.id));
  assert.match(agents.claude.calls.at(-1).prompt, /더 작게/);
  assert.throws(() => hub.approvePlan(m.id, { edits: [{ id: 'one', assignee: 'gemini' }] }));
  hub.approvePlan(m.id, { edits: [{ id: 'one', remove: true }, { id: 'two', assignee: 'codex', model: 'custom-1' }] });
  await finished(m);
  assert.equal(m.status, 'done', m.error);
  const run = agents.codex.calls.find((c) => c.kind === 'task');
  assert.equal(run.model, 'custom-1');
  assert.equal(m.tasks.length, 1);
});

test('논의는 번갈아 말하고, 합의하면 일찍 끝나며, 조건부 승인의 수정 요청도 반영한다', async () => {
  let n = 0;
  const { hub, project, agents } = await setup({
    plan: [task('one', 'claude')],
    codex: {
      discuss: () => (++n === 1 ? { message: '규격 먼저', agree: false, open_issues: ['순서'] } : null),
      check: () => ({ approve: true, message: '하나만', changes: ['경로 수정'] }),
    },
  });
  const m = start(hub, project, { rounds: 5 });
  await finished(m);
  assert.equal(m.status, 'done', m.error);
  assert.deepEqual(m.discussion.filter((d) => d.kind === 'reply').map((d) => d.agent), ['codex', 'claude', 'codex', 'claude']);
  assert.match(agents.claude.calls.find((c) => c.kind === 'discuss').prompt, /규격 먼저/, '뒤에 말하는 쪽은 같은 회차의 상대 말을 본다');
  assert.match(agents.claude.calls.filter((c) => c.kind === 'plan')[1].prompt, /경로 수정/);
});

test('잘못된 계획은 고치게 하고, 끝내 못 고치면 실패로 알린다', async () => {
  const bad = [task('one', 'claude', { depends_on: ['two'] }), task('two', 'codex', { depends_on: ['one'] })];
  const { hub, project, agents } = await setup({ plan: bad });
  const m = start(hub, project);
  await finished(m);
  assert.equal(m.status, 'failed');
  assert.match(m.error, /순환/);
  assert.equal(agents.claude.calls.filter((c) => c.kind === 'plan').length, 3);
});

test('한쪽 분석이 실패해도 다른 쪽 결과는 남고, 혼자 이어 갈 수 있다', async () => {
  const { hub, project, agents } = await setup({
    plan: [task('one', 'claude')],
    codex: { proposal: () => { throw new Error('로그인 만료'); } },
  });
  const m = start(hub, project);
  await finished(m);
  assert.equal(m.status, 'failed');
  assert.match(m.error, /로그인 만료/);
  hub.resumeMission(m.id, { agents: { codex: { enabled: false } } });
  await finished(m);
  assert.equal(m.status, 'done', m.error);
  assert.equal(agents.claude.calls.filter((c) => c.kind === 'proposal').length, 1, '끝난 분석은 다시 하지 않는다');
  assert.equal(m.stages.discuss.status, 'skipped');
});

test('허브를 껐다 켜면 끝난 작업은 두고 멈춘 작업부터 이어 간다', async () => {
  const hang = (c) => (c.title === 'two' ? (write(c, 'half.txt', '반쯤'), new Promise((r) => c.signal.addEventListener('abort', r))) : write(c, `${c.title}.txt`, 'x'));
  const plan = [task('one', 'claude'), task('two', 'claude', { depends_on: ['one'] })];
  const first = await setup({ plan, claude: { task: hang } });
  const m = start(first.hub, first.project, { reviewRounds: 0 });
  await until(() => m.tasks[1]?.status === 'running' && first.agents.claude.calls.some((c) => c.title === 'two'));
  await first.hub.stop();
  assert.equal(m.status, 'interrupted');

  let left;
  const second = await setup({ plan, dir: first.dir, claude: { task: (c) => { left = fs.existsSync(path.join(c.cwd, 'half.txt')); } } });
  const m2 = second.hub.mission(m.id);
  assert.equal(m2.status, 'interrupted');
  second.hub.resumeMission(m2.id);
  await finished(m2);
  assert.equal(m2.status, 'done', m2.error);
  assert.equal(second.agents.claude.calls.filter((c) => c.kind === 'task').length, 1);
  assert.ok(left, '중단 전에 만들던 파일이 남아 있다');
  assert.ok(fs.existsSync(path.join(first.game, 'half.txt')));
});

test('커밋하지 않은 변경이 있으면 물어보고, 취소하면 브랜치를 만들지 않는다', async () => {
  const { hub, project, game } = await setup({ plan: [task('one', 'claude')] });
  fs.writeFileSync(path.join(game, 'mine.txt'), '내 작업');
  const m = start(hub, project);
  const q = await until(() => m.requests.find((r) => r.kind === 'choice'));
  assert.match(q.detail, /mine\.txt/);
  hub.runner(m.id).stop('cancelled');
  await finished(m);
  assert.equal(m.status, 'cancelled');
  assert.equal(git(game, 'symbolic-ref', '--short', 'HEAD'), 'main');
  assert.equal(fs.readFileSync(path.join(game, 'mine.txt'), 'utf8'), '내 작업');
});

test('추가 지시는 진행 중인 대화에 바로, 안 되면 다음 호출에 한 번만 전달된다', async () => {
  let go;
  const steered = [];
  const { hub, project, agents } = await setup({
    plan: [task('one', 'claude'), task('two', 'codex')],
    claude: { task: async (c) => { c.onSteerable((t) => (steered.push(t), true)); await new Promise((r) => (go = r)); } },
  });
  const m = start(hub, project, { reviewRounds: 0 });
  await until(() => go);
  await hub.runner(m.id).addNote('배경은 밤으로');
  go();
  await finished(m);
  assert.equal(steered.length, 1);
  assert.match(agents.claude.calls.find((c) => c.kind === 'verify').prompt, /배경은 밤으로/);
});
