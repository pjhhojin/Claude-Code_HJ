import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { run } from './cli.js';
import { HubError } from './util.js';

const UNITY_IGNORE = `# Unity
/[Ll]ibrary/
/[Tt]emp/
/[Oo]bj/
/[Bb]uild/
/[Bb]uilds/
/[Ll]ogs/
/[Uu]ser[Ss]ettings/
/[Mm]emoryCaptures/
*.csproj
*.sln
*.slnx
*.suo
*.user
*.pidb
*.booproj
.vs/
.idea/
.DS_Store
`;
const COMMON_IGNORE = `node_modules/
dist/
build/
.godot/
Binaries/
DerivedDataCache/
Intermediate/
Saved/
*.blend1
*.blend2
.DS_Store
Thumbs.db
.env
`;

export class Git {
  constructor(cwd) {
    this.cwd = cwd;
  }

  at(cwd) {
    return new Git(cwd);
  }

  async try(...args) {
    return run('git', ['-c', 'core.quotepath=off', '-c', 'core.longpaths=true', '-c', 'commit.gpgsign=false', ...args], {
      cwd: this.cwd,
      timeout: 300000,
      env: { GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', LC_ALL: 'C' },
    });
  }

  async git(...args) {
    const r = await this.try(...args);
    if (r.code !== 0) {
      throw new HubError(`git ${args[0]} 실패: ${(r.stderr || r.stdout || r.error?.message || '').trim().slice(0, 800)}`, 500);
    }
    return r.stdout.trimEnd();
  }

  async root() {
    const r = await this.try('rev-parse', '--show-toplevel');
    return r.code === 0 ? path.resolve(r.stdout.trim()) : null;
  }

  async status() {
    const root = await this.root();
    if (!root) return { repo: false };
    const head = await this.try('rev-parse', '--verify', 'HEAD');
    const branch = (await this.try('symbolic-ref', '--short', '-q', 'HEAD')).stdout.trim();
    const dirty = (await this.git('status', '--porcelain')).split('\n').filter(Boolean);
    return { repo: true, root, branch, hasCommit: head.code === 0, dirtyCount: dirty.length, dirty: dirty.slice(0, 30) };
  }

  async init(engine) {
    const ignore = path.join(this.cwd, '.gitignore');
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, engine === 'unity' ? UNITY_IGNORE + COMMON_IGNORE : COMMON_IGNORE);
    if (!(await this.root())) await this.git('init', '-b', 'main');
    await this.commitAll('DuoForge: 최초 상태 저장');
  }

  async #identity() {
    const r = await this.try('config', 'user.email');
    return r.stdout.trim() ? [] : ['-c', 'user.name=DuoForge', '-c', 'user.email=duoforge@localhost'];
  }

  /** 변경이 없으면 false. 중간 저장 커밋이므로 사용자의 커밋 훅은 돌리지 않는다. */
  async commitAll(message) {
    await this.git('add', '-A');
    const hasHead = (await this.try('rev-parse', '--verify', 'HEAD')).code === 0;
    const merging = (await this.try('rev-parse', '-q', '--verify', 'MERGE_HEAD')).code === 0;
    if (hasHead && !merging && (await this.try('diff', '--cached', '--quiet')).code === 0) return false;
    await this.git(...(await this.#identity()), 'commit', '--no-verify', '--allow-empty', '-m', message);
    return true;
  }

  head() {
    return this.git('rev-parse', 'HEAD');
  }

  /** base 이후의 모든 변경(새 파일 포함) */
  async changes(base) {
    await this.git('add', '-A');
    const names = await this.git('diff', '--cached', '--name-status', '-M', base);
    const files = names
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [s, ...p] = l.split('\t');
        return { status: s[0], path: p.at(-1) };
      });
    return { files, diff: files.length ? await this.git('diff', '--cached', '-M', base) : '' };
  }

  /** 커밋된 파일의 내용을 바이너리 그대로 읽는다 */
  blob(ref, file) {
    return new Promise((resolve) => {
      execFile('git', ['cat-file', 'blob', `${ref}:${file}`], { cwd: this.cwd, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (e, out) => resolve(e ? null : out));
    });
  }

  async stash(label) {
    if (!(await this.git('status', '--porcelain'))) return false;
    await this.git(...(await this.#identity()), 'stash', 'push', '-u', '-m', label);
    return true;
  }

  async merge(ref, message) {
    const r = await this.try(...(await this.#identity()), 'merge', '--no-ff', '--no-verify', '-m', message, ref);
    if (r.code === 0) return { ok: true };
    const conflicts = (await this.git('diff', '--name-only', '--diff-filter=U')).split('\n').filter(Boolean);
    return { ok: false, conflicts, message: (r.stderr || r.stdout).trim().slice(0, 800) };
  }

  async abortMerge() {
    if ((await this.try('rev-parse', '-q', '--verify', 'MERGE_HEAD')).code === 0) await this.git('merge', '--abort');
  }

  async hasConflictMarkers(files) {
    const left = [];
    for (const f of files) {
      try {
        if (/^(<{7}|>{7}) /m.test(fs.readFileSync(path.join(this.cwd, f), 'utf8'))) left.push(f);
      } catch {
        /* 삭제로 해결한 파일 */
      }
    }
    return left;
  }

  async addWorktree(dir, branch, base) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    await this.git('worktree', 'prune');
    await this.git('worktree', 'add', '-B', branch, dir, base);
  }

  async removeWorktree(dir, branch) {
    if (fs.existsSync(dir)) await this.try('worktree', 'remove', '--force', dir);
    await this.try('worktree', 'prune');
    if (branch) await this.try('branch', '-D', branch);
  }
}
