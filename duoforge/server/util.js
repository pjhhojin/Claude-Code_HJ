import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const newId = (prefix = '') => prefix + crypto.randomBytes(5).toString('hex');
export const now = () => Date.now();
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 사용자에게 그대로 보여줘도 되는 오류. status는 HTTP 응답 코드로 쓰인다. */
export class HubError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/** 임시 파일에 쓴 뒤 교체해서, 도중에 꺼져도 파일이 깨지지 않게 한다. */
export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readJson(file, fallback) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
  try {
    return JSON.parse(raw);
  } catch {
    // 손상된 파일은 덮어쓰지 않고 옆에 남겨 둔다.
    fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
    return fallback;
  }
}

export const clip = (s, n) => {
  s = String(s ?? '');
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

/** 한 줄씩 콜백으로 넘기는 스트림 분리기 */
export function lineSplitter(onLine) {
  let buf = '';
  return (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onLine(line);
    }
  };
}
