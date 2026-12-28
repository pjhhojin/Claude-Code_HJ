import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { parseJson } from '../server/agents/codex.js';
import * as S from '../server/agents/schemas.js';
import { listDrives } from '../server/http.js';
import { LockManager } from '../server/locks.js';
import { startDuoForge } from '../server/index.js';
import { until, tmp } from './helpers.js';

test('잠금: 여러 개를 한 번에 얻고 새치기하지 않는다', async () => {
  const l = new LockManager();
  const order = [];
  const r1 = await l.acquire(['a']);
  const p2 = l.acquire(['a', 'b']).then((r) => (order.push(2), r));
  const p3 = l.acquire(['b']).then((r) => (order.push(3), r));
  const c = await l.acquire(['c']);
  c();
  r1();
  (await p2)();
  (await p3)();
  assert.deepEqual(order, [2, 3]);
});

test('잠금: 기다리다 취소하면 뒤쪽이 막히지 않는다', async () => {
  const l = new LockManager();
  await l.acquire(['a']);
  const ctrl = new AbortController();
  const p2 = l.acquire(['a', 'b'], { signal: ctrl.signal });
  const p3 = l.acquire(['b']);
  ctrl.abort();
  await assert.rejects(p2);
  await p3;
});

test('스키마는 Codex 구조화 출력 조건을 지킨다', () => {
  const check = (s, at) => {
    if (s.type === 'object') {
      assert.equal(s.additionalProperties, false, at);
      assert.deepEqual(s.required, Object.keys(s.properties), at);
      for (const [k, v] of Object.entries(s.properties)) check(v, `${at}.${k}`);
    }
    if (s.type === 'array') check(s.items, `${at}[]`);
  };
  for (const [k, v] of Object.entries(S)) check(typeof v === 'function' ? v(['claude'], []) : v, k);
});

test('감싸진 JSON도 읽는다', () => {
  assert.deepEqual(parseJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.equal(parseJson('없음'), undefined);
});

test('드라이브 목록: 있는 것만 보여 주고 응답 없는 드라이브는 기다리지 않는다', async () => {
  const access = (d) => (['C:\\', 'E:\\'].includes(d) ? Promise.resolve() : d === 'Z:\\' ? new Promise(() => {}) : Promise.reject(new Error('없음')));
  assert.deepEqual(await listDrives('win32', access), ['C:\\', 'E:\\']);
  assert.deepEqual(await listDrives('linux', access), []);
});

test('드라이브나 사용자 폴더 전체는 프로젝트로 등록하지 않는다', async (t) => {
  const app = await startDuoForge({ dir: tmp(), port: 0, demo: true });
  t.after(() => app.stop());
  for (const dir of [path.parse(os.homedir()).root, os.homedir(), path.dirname(os.homedir())]) {
    await assert.rejects(app.hub.addProject({ path: dir, initGit: true }), /전체는 프로젝트로 쓸 수 없습니다/);
  }
  const p = await app.hub.addProject({ path: path.join(tmp(), 'my-game'), create: true, initGit: true });
  assert.equal(p.name, 'my-game');
});

test('HTTP: 연결 코드는 한 번만 쓸 수 있고 인증 없이는 아무것도 못 한다', async (t) => {
  const app = await startDuoForge({ dir: tmp(), port: 0, demo: true });
  t.after(() => app.stop());
  const base = `http://127.0.0.1:${app.server.port}`;
  const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

  assert.equal((await fetch(`${base}/api/fs`)).status, 401);
  assert.equal((await post('/api/pair', { code: 'x' })).status, 401);
  const code = app.openUrl().split('pair=')[1];
  assert.equal((await post('/api/pair', { code }, { origin: 'http://evil.example' })).status, 403);
  const ok = await post('/api/pair', { code, name: '테스트' });
  assert.equal(ok.status, 200);
  const set = ok.headers.get('set-cookie');
  assert.match(set, /HttpOnly; SameSite=Strict/);
  const cookie = set.split(';')[0];
  assert.equal((await post('/api/pair', { code })).status, 401, '재사용 불가');
  assert.ok(!fs.readFileSync(path.join(app.hub.store.dir, 'devices.json'), 'utf8').includes(cookie.split('=')[1]), '토큰 원문을 저장하지 않는다');

  assert.equal((await fetch(`${base}/api/fs`, { headers: { cookie } })).status, 200);
  assert.equal((await fetch(`${base}/api/projects`, { method: 'POST', headers: { cookie, 'content-type': 'text/plain' }, body: '{}' })).status, 415);
  assert.equal((await fetch(`${base}/..%2f..%2fpackage.json`)).status, 404);
  assert.equal((await fetch(`${base}/%2e%2e/package.json`)).status, 404);

  const refused = new WebSocket(`${base.replace('http', 'ws')}/ws`, { headers: { cookie, origin: 'http://evil.example' } });
  await new Promise((r) => refused.once('error', r));
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`, { headers: { cookie, origin: base } });
  const hello = JSON.parse(await new Promise((r) => ws.once('message', (d) => r(String(d)))));
  assert.equal(hello.type, 'hello');
  assert.ok(!JSON.stringify(hello).includes('"hash"'));
  const closed = new Promise((r) => ws.once('close', r));
  await fetch(`${base}/api/devices/${app.hub.store.devices[0].id}`, { method: 'DELETE', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
  await closed;
  assert.equal((await fetch(`${base}/api/fs`, { headers: { cookie } })).status, 401, '해제한 기기는 바로 끊긴다');
});

test('데모 미션이 끝까지 돈다', async (t) => {
  const { demoParts } = await import('../server/agents/demo.js');
  const { Hub } = await import('../server/hub.js');
  const parts = await demoParts(tmp(), { speed: 0.01 });
  const hub = new Hub(parts);
  await parts.setup(hub);
  await hub.registry.refreshAll();
  t.after(() => hub.stop());
  const { id } = hub.createMission({ projectId: hub.store.projects[0].id, prompt: '데모', config: { autoApprove: true } });
  const m = hub.mission(id);
  await until(() => m.status !== 'running');
  assert.equal(m.status, 'done', m.error);
  assert.equal(m.tasks.filter((x) => x.status === 'done').length, 6);
});
