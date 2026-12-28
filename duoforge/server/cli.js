import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const win = process.platform === 'win32';

/**
 * 데스크톱 앱으로 실행하면 셸의 PATH를 물려받지 못하는 경우가 많다(특히 macOS).
 * CLI가 흔히 설치되는 폴더를 PATH 뒤에 덧붙인다.
 */
export function extendPath() {
  const h = os.homedir();
  const nvm = path.join(h, '.nvm', 'versions', 'node');
  let nvmBins = [];
  try {
    nvmBins = fs.readdirSync(nvm).sort().reverse().map((v) => path.join(nvm, v, 'bin'));
  } catch {
    /* nvm 없음 */
  }
  const extra = win
    ? [
        path.join(h, '.local', 'bin'),
        path.join(process.env.APPDATA || '', 'npm'),
        path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links'),
        path.join(h, '.cargo', 'bin'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs'),
      ]
    : [
        path.join(h, '.local', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        path.join(h, '.npm-global', 'bin'),
        path.join(h, '.volta', 'bin'),
        path.join(h, '.bun', 'bin'),
        path.join(h, '.cargo', 'bin'),
        ...nvmBins,
      ];
  const key = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const cur = (process.env[key] || '').split(path.delimiter);
  process.env[key] = [...cur, ...extra.filter((p) => path.isAbsolute(p) && !cur.includes(p))].join(path.delimiter);
}

export function which(name) {
  const dirs = (process.env.PATH || process.env.Path || '').split(path.delimiter);
  const exts = win ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const d of dirs) {
    for (const ext of exts) {
      const p = path.join(d, name + ext);
      try {
        if (fs.statSync(p).isFile()) {
          if (!win) fs.accessSync(p, fs.constants.X_OK);
          return p;
        }
      } catch {
        /* 다음 후보 */
      }
    }
  }
  return null;
}

/**
 * 셸 없이 바로 실행할 수 있는 { cmd, args }로 바꾼다.
 * Windows의 npm .cmd 래퍼는 셸 없이는 못 띄우고, 셸을 쓰면 인자 이스케이프가 위험하므로
 * 래퍼가 가리키는 실제 exe/js를 찾아서 실행한다.
 */
export function resolveExecutable(name, override) {
  const file = override && fs.existsSync(override) ? override : which(name);
  if (!file) return null;
  if (/\.(cmd|bat)$/i.test(file)) {
    const targets = [...fs.readFileSync(file, 'utf8').matchAll(/%(?:~dp0|dp0%)\\?([^"%\r\n]+?\.(?:exe|c?js|mjs))"/gi)]
      .map((m) => path.join(path.dirname(file), m[1]))
      .filter((p) => fs.existsSync(p) && path.basename(p).toLowerCase() !== 'node.exe');
    if (!targets.length) return null;
    return fromTarget(targets[0]);
  }
  return fromTarget(file);
}

function fromTarget(file) {
  if (/\.(c|m)?js$/i.test(file)) {
    const node = which('node');
    return node ? { cmd: node, args: [file], file } : null;
  }
  return { cmd: file, args: [], file };
}

/** 허브 자신의 실행 환경이 자식에게 새어 나가지 않게 정리한 환경 변수 */
export function childEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.CLAUDECODE;
  return env;
}

export function run(cmd, args, { cwd, timeout = 20000, env, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      { cwd, timeout, env: childEnv(env), maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) =>
        resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr, error: err }),
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

/** 허브와 별개로 계속 떠 있을 GUI 프로그램(유니티, 블렌더) 실행 */
export function launchDetached(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, detached: true, stdio: 'ignore', env: childEnv() });
    p.once('error', reject);
    p.once('spawn', () => {
      p.unref();
      resolve();
    });
  });
}

/** 자식이 띄운 손자(MCP 서버 등)까지 함께 종료 */
export function killTree(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode) return;
  if (win) {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
    return;
  }
  const signal = (s) => {
    try {
      process.kill(-child.pid, s); // detached로 띄운 프로세스 그룹
    } catch {
      child.kill(s);
    }
  };
  signal('SIGTERM');
  const t = setTimeout(() => child.exitCode === null && !child.signalCode && signal('SIGKILL'), 3000);
  t.unref();
  child.once('exit', () => clearTimeout(t));
}

export function spawnPiped(cmd, args, { cwd, env } = {}) {
  return spawn(cmd, args, {
    cwd,
    env: childEnv(env),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: !win,
    windowsHide: true,
  });
}
