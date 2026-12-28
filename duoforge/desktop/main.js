import { app, BrowserWindow, dialog, Menu, nativeImage, Notification, powerSaveBlocker, shell, Tray } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTIVE } from '../server/engine.js';
import { startDuoForge } from '../server/index.js';

const icon = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'icons', 'icon-192.png');
let hub;
let win;
let tray;
let quitting = false;

function openWindow() {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    return win.focus();
  }
  win = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 380,
    minHeight: 560,
    backgroundColor: '#14171c',
    icon,
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  const url = hub.openUrl();
  const { origin } = new URL(url);
  const outside = (u) => /^https?:/.test(u) && shell.openExternal(u);
  win.webContents.setWindowOpenHandler(({ url: u }) => {
    if (new URL(u).origin === origin) return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true } };
    outside(u);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, u) => {
    if (new URL(u).origin === origin) return;
    e.preventDefault();
    outside(u);
  });
  // 창을 닫아도 휴대폰에서 계속 쓸 수 있게 허브는 트레이에 남긴다
  win.on('close', (e) => {
    if (quitting || !tray) return;
    e.preventDefault();
    win.hide();
  });
  win.on('closed', () => (win = null));
  win.loadURL(url);
}

function watchMissions() {
  let blocker = null;
  hub.hub.on('message', (m) => {
    if (m.type === 'toast' && m.level === 'attention' && !win?.isFocused()) {
      const n = new Notification({ title: 'DuoForge', body: m.text, icon });
      n.on('click', () => {
        openWindow();
        win.webContents.executeJavaScript(`location.hash = ${JSON.stringify(`#/m/${m.missionId}`)}`);
      });
      n.show();
    }
    if (m.type !== 'mission') return;
    // 작업 중에는 PC가 절전으로 들어가지 않게 한다
    const busy = [...hub.hub.missions.values()].some((x) => ACTIVE.includes(x.status));
    if (busy && blocker === null) blocker = powerSaveBlocker.start('prevent-app-suspension');
    if (!busy && blocker !== null) {
      powerSaveBlocker.stop(blocker);
      blocker = null;
    }
  });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', openWindow);
  app.on('activate', () => hub && openWindow());
  app.on('window-all-closed', () => !tray && app.quit());
  app.on('before-quit', (e) => {
    if (quitting) return;
    quitting = true;
    if (!hub) return;
    e.preventDefault();
    hub.stop().finally(() => app.quit());
  });
  app.whenReady().then(async () => {
    try {
      hub = await startDuoForge({ demo: process.argv.includes('--demo') });
    } catch (e) {
      dialog.showErrorBox('DuoForge를 시작하지 못했습니다', e.code === 'EADDRINUSE' ? '이미 다른 DuoForge가 실행 중입니다. 터미널에서 켠 허브가 있다면 먼저 종료해 주세요.' : e.message);
      return app.quit();
    }
    watchMissions();
    try {
      tray = new Tray(nativeImage.createFromPath(icon).resize({ width: 18, height: 18 }));
      tray.setToolTip('DuoForge');
      tray.setContextMenu(Menu.buildFromTemplate([{ label: '열기', click: openWindow }, { type: 'separator' }, { label: '종료', click: () => app.quit() }]));
      tray.on('click', openWindow);
    } catch {
      tray = null; // 트레이가 없는 환경에서는 창을 닫으면 종료한다
    }
    openWindow();
  });
}
