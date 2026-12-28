import { killTree, spawnPiped } from './cli.js';
import { clip, lineSplitter } from './util.js';

const INIT = {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'duoforge', version: '0.1.0' },
};

/** MCP 서버에 실제로 붙어 도구 목록을 받아 본다. */
export async function probeMcp(server, timeoutMs = 60000) {
  return server.url ? probeHttp(server, timeoutMs) : probeStdio(server, timeoutMs);
}

function probeStdio({ command, args = [], env = {} }, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawnPiped(command, args, { env });
    let stderr = '';
    let info;
    const finish = (fn, v) => {
      clearTimeout(timer);
      killTree(child);
      fn(v);
    };
    const timer = setTimeout(() => finish(reject, new Error(`응답 시간 초과${stderr ? `: ${clip(stderr.trim().slice(-300), 300)}` : ''}`)), timeoutMs);
    const send = (o) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
    child.stdin.on('error', () => {});
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-2000)));
    child.once('error', (e) => finish(reject, new Error(`실행할 수 없습니다: ${e.message}`)));
    child.once('exit', (code) => finish(reject, new Error(`서버가 종료되었습니다(코드 ${code}): ${clip(stderr.trim().slice(-300), 300)}`)));
    child.stdout.on(
      'data',
      lineSplitter((line) => {
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          return;
        }
        if (m.error && (m.id === 1 || m.id === 2)) return finish(reject, new Error(m.error.message));
        if (m.id === 1) {
          info = m.result.serverInfo;
          send({ method: 'notifications/initialized' });
          send({ id: 2, method: 'tools/list' });
        } else if (m.id === 2) finish(resolve, { info, tools: m.result.tools.map((t) => t.name) });
      }),
    );
    send({ id: 1, method: 'initialize', params: INIT });
  });
}

async function probeHttp({ url, headers = {} }, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  let session;
  const call = async (body) => {
    const r = await fetch(url, {
      method: 'POST',
      signal,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
        ...(session ? { 'mcp-session-id': session } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', ...body }),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    session = r.headers.get('mcp-session-id') || session;
    if (body.id === undefined) return void r.body?.cancel();
    const text = await r.text();
    const json = r.headers.get('content-type')?.includes('event-stream')
      ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5))).find((m) => m.id === body.id)
      : JSON.parse(text);
    if (!json) throw new Error('빈 응답');
    if (json.error) throw new Error(json.error.message);
    return json.result;
  };
  const init = await call({ id: 1, method: 'initialize', params: INIT });
  await call({ method: 'notifications/initialized' });
  const { tools } = await call({ id: 2, method: 'tools/list' });
  return { info: init.serverInfo, tools: tools.map((t) => t.name) };
}
