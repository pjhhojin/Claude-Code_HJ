import crypto from 'node:crypto';
import { newId } from './util.js';

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const COOKIE = 'duoforge';
const PAIR_TTL = 5 * 60 * 1000;

/**
 * 허브는 PC에서 임의의 명령을 실행할 수 있으므로 이 PC에서 접속하더라도 인증이 필요하다.
 * QR/링크에 담긴 1회용 코드를 기기 토큰으로 바꾸고, 서버에는 토큰의 해시만 남긴다.
 */
export class Auth {
  constructor(store) {
    this.store = store;
    this.codes = new Map();
  }

  createPairCode() {
    const now = Date.now();
    for (const [k, exp] of this.codes) if (exp < now) this.codes.delete(k);
    const code = crypto.randomBytes(18).toString('base64url');
    this.codes.set(code, now + PAIR_TTL);
    return { code, expiresAt: now + PAIR_TTL };
  }

  redeem(code, name) {
    const exp = this.codes.get(code);
    this.codes.delete(code);
    if (!exp || exp < Date.now()) return null;
    const token = crypto.randomBytes(32).toString('base64url');
    const device = { id: newId('d'), name: String(name || '기기').slice(0, 60), hash: sha(token), createdAt: Date.now(), lastSeen: Date.now() };
    this.store.devices.push(device);
    this.store.save('devices');
    return { token, device };
  }

  cookie(token) {
    return `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`;
  }

  deviceFor(req) {
    const raw = (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`));
    if (!raw) return null;
    const hash = sha(raw.slice(COOKIE.length + 1));
    const d = this.store.devices.find((x) => x.hash === hash);
    if (d && Date.now() - d.lastSeen > 3600_000) {
      d.lastSeen = Date.now();
      this.store.save('devices');
    }
    return d || null;
  }

  revoke(id) {
    this.store.devices = this.store.devices.filter((d) => d.id !== id);
    this.store.save('devices');
  }

  /** 다른 사이트가 브라우저를 통해 보내는 요청 차단 */
  static sameOrigin(req) {
    const o = req.headers.origin;
    if (!o) return true;
    try {
      return new URL(o).host === req.headers.host;
    } catch {
      return false;
    }
  }
}
