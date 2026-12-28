#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { startDuoForge } from '../server/index.js';

const { values } = parseArgs({
  options: {
    port: { type: 'string', short: 'p' },
    demo: { type: 'boolean' },
    'no-open': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});
if (values.help) {
  console.log(`DuoForge: Claude Code와 Codex의 게임 제작 허브

  duoforge             허브를 켜고 브라우저를 엽니다
  --port <번호>         기본 4870
  --no-open            브라우저를 열지 않고 접속 주소만 표시합니다
  --demo               계정과 사용량 없이 가짜 에이전트로 화면을 체험합니다`);
  process.exit(0);
}

let app;
try {
  app = await startDuoForge({ port: values.port && Number(values.port), demo: values.demo });
} catch (e) {
  if (e.code !== 'EADDRINUSE') throw e;
  console.error('이미 같은 포트에서 허브가 실행 중입니다. --port로 다른 번호를 지정하거나 실행 중인 허브를 종료해 주세요.');
  process.exit(1);
}
const url = app.openUrl();
console.log(`DuoForge가 켜졌습니다.\n\n  ${url}\n\n이 주소는 5분 동안 한 번만 쓸 수 있습니다. 끄려면 Ctrl+C를 누르세요.`);

if (!values['no-open']) {
  const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  const p = spawn(cmd, args, { stdio: 'ignore', detached: true });
  p.on('error', () => {});
  p.unref();
}

let stopping = false;
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(s, async () => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log('\n진행 상태를 저장하고 종료합니다…');
    await app.stop();
    process.exit(0);
  });
}
