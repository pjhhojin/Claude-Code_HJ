const abortError = () => Object.assign(new Error('중단됨'), { name: 'AbortError' });

/** 이름이 붙은 잠금 여러 개를 한 번에 전부 얻는다. 일부만 쥐고 기다리지 않으므로 교착이 생기지 않는다. */
export class LockManager {
  held = new Set();
  waiters = [];

  acquire(names, { signal, onWait } = {}) {
    names = [...new Set(names)];
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
      const w = { names, resolve, onAbort: null };
      w.onAbort = () => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(abortError());
        this.#pump(); // 이 대기자에 막혀 있던 뒤쪽을 깨운다
      };
      w.signal = signal;
      signal?.addEventListener('abort', w.onAbort, { once: true });
      this.waiters.push(w);
      this.#pump();
      if (this.waiters.includes(w)) onWait?.(names.filter((n) => this.held.has(n)));
    });
  }

  #pump() {
    const claimed = new Set(); // 앞선 대기자가 원하는 잠금은 새치기하지 않는다
    for (const w of [...this.waiters]) {
      if (w.names.every((n) => !this.held.has(n) && !claimed.has(n))) {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        w.signal?.removeEventListener('abort', w.onAbort);
        w.names.forEach((n) => this.held.add(n));
        let released = false;
        w.resolve(() => {
          if (released) return;
          released = true;
          w.names.forEach((n) => this.held.delete(n));
          this.#pump();
        });
      } else {
        w.names.forEach((n) => claimed.add(n));
      }
    }
  }
}

export class Semaphore {
  constructor(size) {
    this.size = Math.max(1, size);
    this.used = 0;
    this.queue = [];
  }

  acquire(signal) {
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
      const w = {
        go: () => {
          signal?.removeEventListener('abort', w.abort);
          this.used++;
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            this.used--;
            this.#pump();
          });
        },
        abort: () => {
          this.queue = this.queue.filter((x) => x !== w);
          reject(abortError());
        },
      };
      signal?.addEventListener('abort', w.abort, { once: true });
      this.queue.push(w);
      this.#pump();
    });
  }

  #pump() {
    while (this.used < this.size && this.queue.length) this.queue.shift().go();
  }
}
