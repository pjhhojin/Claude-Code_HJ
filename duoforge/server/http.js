import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { WebSocketServer } from 'ws';
import { Auth } from './auth.js';
import { clip, HubError } from './util.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(here, '..', 'web');
// preact + hooks + htm이 한 파일에 든 배포본. 빌드 단계 없이 바로 쓴다.
const VENDOR = { '/vendor/preact.js': path.join(here, '..', 'node_modules/htm/preact/standalone.module.js') };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

export const lanAddresses = () =>
  Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.'))
    .map((i) => i.address);

async function readBody(req) {
  if (!/^application\/json\b/.test(req.headers['content-type'] || '')) throw new HubError('JSON 요청만 받습니다.', 415);
  let size = 0;
  const parts = [];
  for await (const c of req) {
    size += c.length;
    if (size > 1024 * 1024) throw new HubError('요청이 너무 큽니다.', 413);
    parts.push(c);
  }
  try {
    const v = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
    if (v && typeof v === 'object') return v;
  } catch {
    /* 아래에서 처리 */
  }
  throw new HubError('잘못된 JSON입니다.');
}

/** Windows에서는 드라이브마다 최상위가 따로라 "상위 폴더"만으로는 옮겨 갈 수 없다. */
export async function listDrives(platform = process.platform, access = fs.promises.access) {
  if (platform !== 'win32') return [];
  const found = await Promise.all(
    [...'CDEFGHIJKLMNOPQRSTUVWXYZAB'].map((c) => {
      const drive = `${c}:\\`;
      let timer;
      // 끊긴 네트워크 드라이브는 응답이 오래 걸리므로 기다리지 않는다
      const late = new Promise((resolve) => (timer = setTimeout(resolve, 1500, null)));
      return Promise.race([access(drive).then(() => drive, () => null), late]).finally(() => clearTimeout(timer));
    }),
  );
  return found.filter(Boolean).sort();
}

async function listDir(dir) {
  dir = (dir || '').trim().replace(/^"(.*)"$/, '$1') || os.homedir();
  if (/^[a-z]:$/i.test(dir)) dir += path.sep; // "E:"만 쓰면 그 드라이브의 현재 폴더로 해석된다
  if (!path.isAbsolute(dir)) throw new HubError('폴더의 전체 경로를 적어 주세요.');
  dir = path.resolve(dir);
  let names;
  try {
    names = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    throw new HubError('열 수 없는 폴더입니다.');
  }
  const parent = path.dirname(dir);
  return {
    path: dir,
    sep: path.sep,
    parent: parent === dir ? null : parent,
    drives: await listDrives(),
    dirs: names.filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name).sort((a, b) => a.localeCompare(b)).slice(0, 500),
  };
}

export class HttpServer {
  constructor(hub) {
    this.hub = hub;
    this.listeners = new Map();
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
    this.routes = this.#routes();
    hub.on('message', (m) => this.#broadcast(m));
    hub.on('settings', () => this.syncListeners());
    this.pinger = setInterval(() => {
      for (const ws of this.wss.clients) {
        if (!ws.alive) ws.terminate();
        ws.alive = false;
        ws.ping();
      }
    }, 30000);
    this.scanner = setInterval(() => this.syncListeners(), 30000); // 노트북이 다른 네트워크로 옮겨 가는 경우
    this.pinger.unref();
    this.scanner.unref();
  }

  async start(port) {
    this.port = await this.#listen('127.0.0.1', port);
    await this.syncListeners();
    return this.port;
  }

  #listen(host, port) {
    return new Promise((resolve, reject) => {
      const s = http.createServer((req, res) => this.#handle(req, res));
      s.on('upgrade', (req, socket, head) => this.#upgrade(req, socket, head));
      s.once('error', reject);
      s.listen(port, host, () => {
        this.listeners.set(host, s);
        resolve(s.address().port);
      });
    });
  }

  /** 휴대폰 접속을 켰을 때만 이 PC의 네트워크 주소에 문을 연다. */
  async syncListeners() {
    const want = this.hub.store.settings.lan ? lanAddresses() : [];
    for (const [host, s] of this.listeners) {
      if (host === '127.0.0.1' || want.includes(host)) continue;
      this.listeners.delete(host);
      s.close();
      s.closeAllConnections();
    }
    for (const host of want) if (!this.listeners.has(host)) await this.#listen(host, this.port).catch(() => {});
  }

  async stop() {
    clearInterval(this.pinger);
    clearInterval(this.scanner);
    for (const ws of this.wss.clients) ws.terminate();
    await Promise.all(
      [...this.listeners.values()].map(
        (s) =>
          new Promise((r) => {
            s.close(r);
            s.closeAllConnections();
          }),
      ),
    );
  }

  urls() {
    return [...this.listeners.keys()].filter((h) => h !== '127.0.0.1').map((h) => `http://${h}:${this.port}`);
  }

  pairUrl(base = `http://127.0.0.1:${this.port}`) {
    const { code, expiresAt } = this.hub.auth.createPairCode();
    return { url: `${base}/#pair=${code}`, expiresAt };
  }

  /* ---------- 실시간 ---------- */

  #broadcast(m) {
    const s = JSON.stringify(m);
    for (const ws of this.wss.clients) if (ws.readyState === 1) ws.send(s);
  }

  #upgrade(req, socket, head) {
    const device = req.url === '/ws' && Auth.sameOrigin(req) && req.headers.origin && this.hub.auth.deviceFor(req);
    if (!device) return socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      ws.alive = true;
      ws.deviceId = device.id;
      ws.on('pong', () => (ws.alive = true));
      ws.on('error', () => {});
      ws.send(JSON.stringify({ type: 'hello', state: this.hub.state(), missions: [...this.hub.missions.values()].map((m) => this.hub.missionView(m)) }));
    });
  }

  /* ---------- HTTP ---------- */

  async #handle(req, res) {
    for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
    const url = new URL(req.url, 'http://x');
    try {
      if (!url.pathname.startsWith('/api/')) return this.#static(url.pathname, req, res);
      if (!Auth.sameOrigin(req)) throw new HubError('허용되지 않은 요청입니다.', 403);
      if (req.method === 'POST' && url.pathname === '/api/pair') {
        const b = await readBody(req);
        const r = this.hub.auth.redeem(String(b.code || ''), b.name);
        if (!r) throw new HubError('연결 코드가 만료되었거나 이미 사용되었습니다.', 401);
        res.setHeader('set-cookie', this.hub.auth.cookie(r.token));
        this.hub.broadcastState();
        return this.#json(res, { ok: true });
      }
      const device = this.hub.auth.deviceFor(req);
      if (!device) throw new HubError('연결되지 않은 기기입니다.', 401);
      for (const [method, re, fn] of this.routes) {
        const m = method === req.method && re.exec(url.pathname);
        if (!m) continue;
        const body = method === 'GET' ? {} : await readBody(req);
        const out = await fn({ p: m.slice(1).map(decodeURIComponent), q: url.searchParams, body, device, req });
        if (out?.data instanceof Buffer) {
          res.writeHead(200, { 'content-type': out.type, 'cache-control': 'private, max-age=60' });
          return res.end(out.data);
        }
        return this.#json(res, out ?? { ok: true });
      }
      throw new HubError('없는 주소입니다.', 404);
    } catch (e) {
      if (!(e instanceof HubError)) console.error(e);
      if (res.headersSent) return res.destroy();
      this.#json(res, { error: e instanceof HubError ? e.message : `내부 오류: ${clip(e.message, 300)}` }, e.status || 500);
    }
  }

  #json(res, value, status = 200) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(value));
  }

  #static(pathname, req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return this.#json(res, { error: '허용되지 않은 요청입니다.' }, 405);
    let file = VENDOR[pathname];
    if (!file) {
      const rel = path.normalize(decodeURIComponent(pathname)).replace(/^[/\\]+/, '') || 'index.html';
      file = path.join(WEB, rel);
      if (!file.startsWith(WEB + path.sep)) file = null;
    }
    fs.readFile(file || '', (err, data) => {
      if (err) return this.#json(res, { error: '없는 파일입니다.' }, 404);
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(data);
    });
  }

  #routes() {
    const { hub } = this;
    const id = '([\\w-]+)';
    const r = (method, pattern, fn) => [method, new RegExp(`^/api/${pattern}$`), fn];
    return [
      r('GET', 'ping', () => ({ ok: true })),
      r('GET', 'fs', ({ q }) => listDir(q.get('path'))),
      r('POST', 'projects', ({ body }) => hub.addProject(body)),
      r('DELETE', `projects/${id}`, ({ p }) => hub.removeProject(p[0])),
      r('GET', `projects/${id}/status`, ({ p }) => hub.projectStatus(p[0])),
      r('POST', `projects/${id}/unity-bridge`, ({ p }) => hub.connectors.installUnityBridge(hub.project(p[0]))),
      r('POST', 'missions', ({ body }) => hub.createMission(body)),
      r('DELETE', `missions/${id}`, ({ p }) => hub.deleteMission(p[0])),
      r('GET', `missions/${id}/events`, ({ p, q }) => hub.store.readEvents(hub.mission(p[0]).id, { after: Number(q.get('after')) || 0 })),
      r('POST', `missions/${id}/approve`, ({ p, body }) => hub.approvePlan(p[0], body)),
      r('POST', `missions/${id}/requests/${id}`, ({ p, body }) => hub.respond(p[0], p[1], body)),
      r('POST', `missions/${id}/note`, ({ p, body }) => {
        const text = String(body.text || '').trim();
        if (!text) throw new HubError('추가 지시를 적어 주세요.');
        return hub.runner(p[0]).addNote(text);
      }),
      r('POST', `missions/${id}/pause`, ({ p, body }) => hub.runner(p[0]).pause(!!body.on)),
      r('POST', `missions/${id}/cancel`, ({ p }) => hub.runner(p[0]).stop('cancelled')),
      r('POST', `missions/${id}/resume`, ({ p, body }) => hub.resumeMission(p[0], body)),
      r('POST', `missions/${id}/finish`, ({ p, body }) => hub.finishMission(p[0], body.outcome)),
      r('POST', `missions/${id}/tasks/${id}/retry`, ({ p, body }) => hub.runner(p[0]).retryTask(p[1], body)),
      r('POST', `missions/${id}/tasks/${id}/skip`, ({ p }) => hub.runner(p[0]).skipTask(p[1])),
      r('GET', `missions/${id}/tasks/${id}/diff`, ({ p }) => ({ diff: hub.readDiff(p[0], p[1]) })),
      r('GET', `missions/${id}/image`, ({ p, q }) => hub.readImage(p[0], q.get('path') || '')),
      r('POST', `agents/${id}/refresh`, ({ p }) => {
        if (!hub.agents[p[0]]) throw new HubError('알 수 없는 에이전트입니다.', 404);
        return hub.registry.refresh(p[0]).then(() => ({ ok: true }));
      }),
      r('POST', `agents/${id}/update`, ({ p }) => hub.registry.update(p[0]).then(() => ({ ok: true }))),
      r('PUT', 'connectors', ({ body }) => {
        hub.connectors.save(body);
        hub.broadcastState();
      }),
      r('DELETE', `connectors/${id}`, ({ p }) => {
        hub.connectors.remove(p[0]);
        hub.broadcastState();
      }),
      r('POST', `connectors/${id}/test`, async ({ p }) => {
        const s = await hub.connectors.test(p[0]);
        hub.broadcastState();
        return s;
      }),
      r('POST', `connectors/${id}/launch`, ({ p, body }) => hub.connectors.launch(p[0], body.projectId && hub.project(body.projectId))),
      r('PUT', 'settings', ({ body }) => hub.updateSettings(body)),
      r('POST', 'pairing', async ({ body }) => {
        await this.syncListeners();
        let base = String(body.base || '').replace(/\/+$/, '');
        if (base && !/^https?:\/\/[^/\s]+$/.test(base)) throw new HubError('주소는 https://이름 형태로 적어 주세요.');
        base ||= this.urls()[0];
        if (!base) throw new HubError('먼저 휴대폰 접속을 켜 주세요. 켰는데도 안 되면 PC의 네트워크 연결을 확인해 주세요.');
        const { url, expiresAt } = this.pairUrl(base);
        return { url, expiresAt, addresses: this.urls(), svg: await QRCode.toString(url, { type: 'svg', margin: 1 }) };
      }),
      r('DELETE', `devices/${id}`, ({ p }) => {
        hub.auth.revoke(p[0]);
        for (const ws of this.wss.clients) if (ws.deviceId === p[0]) ws.close(4001);
        hub.broadcastState();
      }),
    ];
  }
}
