import { extendPath } from './cli.js';
import { Hub } from './hub.js';
import { HttpServer } from './http.js';

/** 허브 전체를 띄운다. 터미널 실행과 데스크톱 앱이 함께 쓴다. */
export async function startDuoForge({ dir, port, demo = false } = {}) {
  extendPath();
  const parts = demo ? await (await import('./agents/demo.js')).demoParts(dir) : { dir };
  const hub = new Hub(parts);
  await parts.setup?.(hub);
  const server = new HttpServer(hub);
  await server.start(port ?? hub.store.settings.port);
  hub.start();
  return {
    hub,
    server,
    openUrl: () => server.pairUrl().url,
    async stop() {
      await hub.stop();
      await server.stop();
    },
  };
}
