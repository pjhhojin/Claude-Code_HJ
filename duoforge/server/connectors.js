import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { launchDetached, which } from './cli.js';
import { probeMcp } from './mcp-probe.js';
import { HubError, readJson, writeJson } from './util.js';

const UNITY_HTTP = 'http://127.0.0.1:8080';
const UNITY_PACKAGE = 'com.coplaydev.unity-mcp';
const UNITY_PACKAGE_URL = 'https://github.com/CoplayDev/unity-mcp.git?path=/MCPForUnity#main';

const portOpen = (port, host = '127.0.0.1') =>
  new Promise((resolve) => {
    const s = net.connect({ port, host });
    const done = (v) => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(500, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });

/** 와일드카드 한 단계(*)만 지원하는 경로 검색. 최신 버전이 앞에 오도록 정렬한다. */
function findInstalls(patterns) {
  const out = [];
  for (const pattern of patterns) {
    const star = pattern.indexOf('*');
    if (star < 0) {
      if (fs.existsSync(pattern)) out.push(pattern);
      continue;
    }
    const dir = path.dirname(pattern.slice(0, star) + 'x');
    const seg = pattern.slice(dir.length + 1).split(/[\\/]/);
    const [pre, post] = seg[0].split('*');
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    names
      .filter((n) => n.startsWith(pre) && n.endsWith(post))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map((n) => path.join(dir, n, ...seg.slice(1)))
      .filter((p) => fs.existsSync(p))
      .forEach((p) => out.push(p));
  }
  return out;
}

const pf = process.env.ProgramFiles || 'C:\\Program Files';
const BLENDER = {
  win32: [path.join(pf, 'Blender Foundation', 'Blender *', 'blender.exe')],
  darwin: ['/Applications/Blender.app/Contents/MacOS/Blender'],
  linux: ['/usr/bin/blender', '/snap/bin/blender'],
};
const UNITY = {
  win32: [path.join(pf, 'Unity', 'Hub', 'Editor', '*', 'Editor', 'Unity.exe')],
  darwin: ['/Applications/Unity/Hub/Editor/*/Unity.app/Contents/MacOS/Unity'],
  linux: [path.join(os.homedir(), 'Unity', 'Hub', 'Editor', '*', 'Editor', 'Unity')],
};

export function unityProjectVersion(dir) {
  try {
    return /m_EditorVersion:\s*(\S+)/.exec(fs.readFileSync(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'), 'utf8'))?.[1] || null;
  } catch {
    return null;
  }
}

export function detectEngine(dir) {
  if (unityProjectVersion(dir)) return 'unity';
  try {
    const names = fs.readdirSync(dir);
    if (names.includes('project.godot')) return 'godot';
    if (names.some((n) => n.endsWith('.uproject'))) return 'unreal';
    if (names.includes('package.json') || names.includes('index.html')) return 'web';
  } catch {
    /* 폴더 없음 */
  }
  return 'other';
}

/**
 * 커넥터 = 에이전트가 쓸 수 있는 외부 제작 도구(MCP 서버).
 *  exclusive      한 번에 한 작업만 쓸 수 있다(에디터가 하나뿐이므로)
 *  mainWorkspace  복제 작업공간이 아니라 실제 프로젝트 폴더에서 일해야 한다(에디터가 그 폴더를 열고 있으므로)
 */
export class Connectors {
  constructor(store) {
    this.store = store;
    this.status = {};
  }

  builtins() {
    const s = this.store.settings;
    const uvx = which('uvx') || 'uvx';
    return [
      {
        id: 'unity',
        name: 'Unity',
        builtin: true,
        enabled: true,
        exclusive: true,
        mainWorkspace: true,
        purpose: 'Unity 에디터 제어: 씬·게임오브젝트·프리팹·C# 스크립트·에셋 관리, 콘솔 확인, 테스트 실행',
        exe: s.unityPath || findInstalls(UNITY[process.platform] || [])[0] || null,
        homepage: 'https://github.com/CoplayDev/unity-mcp',
        server: {
          command: uvx,
          args: ['--from', 'mcpforunityserver', 'mcp-for-unity', '--transport', 'stdio'],
          env: { DISABLE_TELEMETRY: 'true' },
        },
      },
      {
        id: 'blender',
        name: 'Blender',
        builtin: true,
        enabled: true,
        exclusive: true,
        mainWorkspace: false,
        purpose: 'Blender 제어: 3D 모델링, 머티리얼, 애니메이션, 렌더링, FBX/GLB 내보내기',
        exe: s.blenderPath || which('blender') || findInstalls(BLENDER[process.platform] || [])[0] || null,
        homepage: 'https://github.com/ahujasid/mcp-for-blender',
        server: { command: uvx, args: ['mcp-for-blender'], env: { DISABLE_TELEMETRY: 'true' } },
      },
    ];
  }

  list() {
    const { overrides, custom } = this.store.connectors;
    return [...this.builtins().map((c) => ({ ...c, ...overrides[c.id] })), ...custom].map((c) => ({
      ...c,
      status: this.status[c.id] || null,
    }));
  }

  get(id) {
    const c = this.list().find((x) => x.id === id);
    if (!c) throw new HubError('등록되지 않은 도구입니다.', 404);
    return c;
  }

  save(input) {
    const builtin = this.builtins().find((c) => c.id === input.id);
    if (builtin) {
      const o = (this.store.connectors.overrides[input.id] ||= {});
      if (typeof input.enabled === 'boolean') o.enabled = input.enabled;
    } else {
      const id = String(input.id || '').toLowerCase();
      if (!/^[a-z][a-z0-9_-]{1,30}$/.test(id)) throw new HubError('ID는 영문 소문자로 시작하는 2~31자(영문·숫자·-·_)여야 합니다.');
      const prev = this.store.connectors.custom.find((c) => c.id === id);
      const server = input.server || prev?.server;
      if (server?.url) {
        if (!/^https?:\/\//.test(server.url)) throw new HubError('URL은 http:// 또는 https://로 시작해야 합니다.');
      } else if (!server?.command) throw new HubError('실행 명령 또는 URL이 필요합니다.');
      const c = {
        id,
        name: String(input.name || prev?.name || id),
        enabled: input.enabled ?? prev?.enabled ?? true,
        exclusive: input.exclusive ?? prev?.exclusive ?? true,
        mainWorkspace: input.mainWorkspace ?? prev?.mainWorkspace ?? false,
        purpose: String(input.purpose ?? prev?.purpose ?? ''),
        server: server.url
          ? { url: server.url, headers: server.headers || {} }
          : { command: server.command, args: (server.args || []).map(String), env: server.env || {} },
      };
      this.store.connectors.custom = [...this.store.connectors.custom.filter((x) => x.id !== id), c];
    }
    this.store.save('connectors');
  }

  remove(id) {
    this.store.connectors.custom = this.store.connectors.custom.filter((c) => c.id !== id);
    this.store.save('connectors');
  }

  /** Unity 쪽 창에서 HTTP를 쓰는지 stdio를 쓰는지에 맞춰 접속 방법을 고른다. */
  async serverFor(c) {
    if (c.id !== 'unity') return c.server;
    const http = await this.#unityInstances();
    if (http) return { url: `${UNITY_HTTP}/mcp` };
    return c.server;
  }

  async #unityInstances() {
    try {
      const r = await fetch(`${UNITY_HTTP}/api/instances`, { signal: AbortSignal.timeout(1500) });
      const j = await r.json();
      return j.success && Array.isArray(j.instances) ? j.instances : null;
    } catch {
      return null;
    }
  }

  /** 프로그램(에디터)이 지금 켜져서 연결을 받는 상태인지 */
  async #appOnline(c) {
    if (c.id === 'blender') {
      return (await portOpen(9876))
        ? { online: true, note: 'Blender 애드온 연결됨' }
        : { online: false, note: 'Blender가 꺼져 있거나 MCP 애드온이 시작되지 않았습니다.' };
    }
    if (c.id === 'unity') {
      const list = await this.#unityInstances();
      if (list?.length) return { online: true, note: `연결된 에디터: ${list.map((i) => `${i.project} (${i.unity_version})`).join(', ')}` };
      const dir = path.join(os.homedir(), '.unity-mcp');
      let files = [];
      try {
        files = fs.readdirSync(dir).filter((f) => /^unity-mcp-status-.*\.json$/.test(f));
      } catch {
        /* 설치 전 */
      }
      for (const f of files) {
        const s = readJson(path.join(dir, f), null);
        if (s?.unity_port && (await portOpen(s.unity_port))) return { online: true, note: `연결된 에디터: ${s.project_name} (${s.unity_version})` };
      }
      return { online: false, note: 'Unity 에디터에서 MCP for Unity 창이 연결되지 않았습니다.' };
    }
    return { online: true, note: '' };
  }

  /** 가벼운 확인: 미션 시작 전에 매번 부른다 */
  async refresh() {
    await Promise.all(
      this.list()
        .filter((c) => c.enabled)
        .map(async (c) => {
          this.status[c.id] = { ...this.status[c.id], ...(await this.#appOnline(c)), checkedAt: Date.now() };
        }),
    );
  }

  /** 전체 확인: MCP 서버를 실제로 띄워 도구 목록까지 받는다 */
  async test(id) {
    const c = this.get(id);
    const app = await this.#appOnline(c);
    try {
      const { info, tools } = await probeMcp(await this.serverFor(c));
      this.status[id] = { ...app, server: 'ok', serverInfo: info, tools, error: null, checkedAt: Date.now() };
    } catch (e) {
      const hint = !c.server.url && !which(c.server.command) && !fs.existsSync(c.server.command) ? ` (${path.basename(c.server.command)}가 설치되어 있지 않습니다)` : '';
      this.status[id] = { ...app, server: 'error', tools: [], error: e.message + hint, checkedAt: Date.now() };
    }
    return this.status[id];
  }

  async launch(id, project) {
    const c = this.get(id);
    if (!c.exe) throw new HubError(`${c.name} 실행 파일을 찾지 못했습니다. 설정에서 경로를 지정해 주세요.`);
    if (id === 'unity') {
      if (!project) throw new HubError('Unity는 프로젝트를 골라서 열어야 합니다.');
      const want = unityProjectVersion(project.path);
      if (!want) throw new HubError('이 폴더는 Unity 프로젝트가 아닙니다.');
      // 다른 버전으로 열면 프로젝트가 업그레이드되어 버리므로 같은 버전만 허용한다.
      const exe = c.exe.includes(want) || this.store.settings.unityPath ? c.exe : findInstalls(UNITY[process.platform] || []).find((p) => p.includes(want));
      if (!exe) throw new HubError(`이 프로젝트에 맞는 Unity ${want}이(가) 설치되어 있지 않습니다.`);
      return launchDetached(exe, ['-projectPath', project.path], project.path);
    }
    return launchDetached(c.exe, [], project?.path);
  }

  /** Unity 프로젝트에 MCP 패키지를 추가한다. 에디터가 다음 포커스 때 내려받는다. */
  installUnityBridge(project) {
    const file = path.join(project.path, 'Packages', 'manifest.json');
    if (!fs.existsSync(file)) throw new HubError('Packages/manifest.json이 없습니다. Unity 프로젝트가 맞는지 확인해 주세요.');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (manifest.dependencies?.[UNITY_PACKAGE]) return { already: true };
    manifest.dependencies = { [UNITY_PACKAGE]: UNITY_PACKAGE_URL, ...manifest.dependencies };
    writeJson(file, manifest);
    return { already: false };
  }

  hasUnityBridge(project) {
    return !!readJsonSafe(path.join(project.path, 'Packages', 'manifest.json'))?.dependencies?.[UNITY_PACKAGE];
  }
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}
