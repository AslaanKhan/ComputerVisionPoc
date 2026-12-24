// The desktop app: one main process that opens the windows, runs the gateway they talk to, and keeps
// the engine (recorders on this network) as a second process.
import { app, BrowserWindow, Menu, Notification, clipboard, dialog, powerMonitor, safeStorage, screen, session as sessions, shell, utilityProcess } from 'electron';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBackend } from './gateway/backend.js';
import { createCookieJar } from './gateway/cookie-jar.js';
import { createGateway, TOKEN_COOKIE } from './gateway/gateway.js';
import { createDesktopApi } from './desktop-api.js';
import { createPublisher } from './publish.js';
import { createEngineHost } from './engine/host.js';
import { createLeftoverEnder } from './engine/leftover.js';
import { createLogFile } from './log-file.js';
import { readServerConfig } from './server-config.js';
import { parseNotes } from './release-notes.js';
import { createTroubleshooter } from './troubleshoot.js';
import { createUpdates } from './updates.js';
import { createWhatsNew } from './whats-new.js';
import { createPages } from './shell/pages.js';
import { createWindows } from './shell/windows.js';
import { createStateFile, readEngineKey } from './state-file.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.join(HERE, '..');
/** The web app's files: beside the program when installed, the folder next door while developing. */
const VIEWER_DIR = app.isPackaged ? path.join(process.resourcesPath, 'viewer') : path.join(APP_DIR, '..', 'nvr-viewer');
const FFMPEG = app.isPackaged ? path.join(process.resourcesPath, 'ffmpeg', 'ffmpeg.exe') : path.join(APP_DIR, 'vendor', 'ffmpeg', 'ffmpeg.exe');
const PARTITION = 'persist:nvr';
/** Updates at night (only when chosen): between these hours, on a PC nobody has touched for this long. */
const NIGHT = Object.freeze({ from: 2, to: 5, idleSeconds: 30 * 60 });
const isNight = () => { const hour = new Date().getHours(); return hour >= NIGHT.from && hour < NIGHT.to && powerMonitor.getSystemIdleTime() >= NIGHT.idleSeconds; };

// Only while developing: another data folder and another server, to try things without touching the real ones.
if (!app.isPackaged && process.env.NVR_DESKTOP_DATA) app.setPath('userData', path.resolve(process.env.NVR_DESKTOP_DATA));
const configFile = (!app.isPackaged && process.env.NVR_DESKTOP_SERVER) || path.join(APP_DIR, 'config', 'server.json');

/** The page that asked gets its answer first. */
const ANSWER_MS = 300;
const quitSoon = () => { setTimeout(() => app.quit(), ANSWER_MS); };

const fromViewer = (file) => import(pathToFileURL(path.join(VIEWER_DIR, file)).href);

/** The Help menu (Alt shows the menus): works also when the page itself does not. */
function helpMenu({ troubleshooter, openLogs, restart }) {
  const check = async () => {
    const { checks, report } = await troubleshooter.run();
    const wrong = checks.filter((c) => !c.ok);
    const { response } = await dialog.showMessageBox({
      type: wrong.length ? 'warning' : 'info', title: 'NVR Viewer',
      message: wrong.length ? wrong.map((c) => c.title).join('\n') : 'Everything the app can check is working',
      detail: wrong.length ? wrong.map((c) => c.fix).join('\n\n') : checks.map((c) => c.title).join('\n'),
      buttons: ['Close', 'Copy for support'], defaultId: 0, cancelId: 0,
    });
    if (response === 1) clipboard.writeText(report);
  };
  return [
    { label: 'Find out what is wrong', accelerator: 'F1', click: () => { check().catch(() => undefined); } },
    { label: 'Open the folder with logs', click: openLogs },
    { type: 'separator' },
    { label: 'Restart the app', click: restart },
  ];
}

async function start() {
  const data = app.getPath('userData');
  const isFirstRun = !existsSync(path.join(data, 'state.bin'));
  const logs = path.join(data, 'logs');
  const logger = createLogFile(path.join(logs, 'app.log'));
  const config = readServerConfig(configFile);
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows could not provide its password protection, so nothing would be stored safely.');
  const memory = createStateFile({ file: path.join(data, 'state.bin'), cipher: safeStorage, logger });
  const engineKey = readEngineKey({ file: path.join(data, 'engine-key.bin'), cipher: safeStorage, makeKey: () => randomBytes(32).toString('base64') });
  const engineData = path.join(data, 'engine');
  if (engineKey.isNew && existsSync(path.join(engineData, 'nvrs.json'))) {
    logger.warn('Windows no longer opens the key of the recorder passwords kept on this PC.');
    dialog.showMessageBox({ type: 'warning', message: 'The recorder passwords on this PC can no longer be read', detail: "Windows changed the protection they were saved with (this can happen after a password reset). Open each recorder on this network and type its password again. Recorders on the server aren't affected." });
  }

  const [{ createStaticHandler }, { validateViews }, { validateTours }] = await Promise.all([fromViewer('src/web/static.js'), fromViewer('src/views.js'), fromViewer('src/tours.js')]);
  const host = createEngineHost({
    fork: () => {
      const child = utilityProcess.fork(path.join(HERE, 'engine', 'child.js'), [], { serviceName: 'NVR Viewer engine', stdio: 'pipe' });
      child.stdout.on('data', (d) => logger.info(`engine: ${String(d).trim()}`));
      child.stderr.on('data', (d) => logger.warn(`engine: ${String(d).trim()}`));
      return child;
    },
    viewerDir: VIEWER_DIR, dataDir: engineData, ffmpeg: FFMPEG, key: engineKey.key, memory, logger,
    endMedia: createLeftoverEnder(path.join(VIEWER_DIR, 'bin', 'go2rtc.exe')),
  });

  const jar = createCookieJar({ saved: memory.get('cookies') ?? {}, onChange: (cookies) => memory.set('cookies', cookies) });
  const server = createBackend({ base: config.url, name: config.name, ca: config.caPem, jar, headers: { 'user-agent': `NVR-Viewer-Desktop/${app.getVersion()} (Windows)` } });
  const info = () => ({ version: app.getVersion(), serverUrl: config.url, serverName: config.name });
  let windows = null;
  // While developing, "start with Windows" would start Electron without the app.
  const login = { get: () => app.getLoginItemSettings().openAtLogin, set: (openAtLogin) => { if (app.isPackaged) app.setLoginItemSettings({ openAtLogin }); } };
  // Only the installed app can be updated: while developing there is nothing to replace.
  const updates = app.isPackaged ? createUpdates({
    server, version: app.getVersion(), publicKey: readFileSync(path.join(APP_DIR, 'config', 'update-key.pub'), 'utf8'), dir: path.join(data, 'updates'), logger, quit: quitSoon, memory, isNight,
    onFound: ({ version, stage, hasSecurityFix }) => {
      const what = `${hasSecurityFix ? 'It includes a security fix. ' : ''}${stage === 'ready' ? 'It installs when you close the app.' : 'Open Settings to install it.'} What\'s new is in Settings, under Updates.`;
      const note = new Notification({ title: `NVR Viewer ${version} is ready`, body: what });
      note.on('click', () => windows?.focus());
      note.show();
    },
  }) : null;
  const whatsNew = createWhatsNew({ memory, version: app.getVersion(), notes: parseNotes(readFileSync(path.join(APP_DIR, 'config', 'release-notes.json'), 'utf8')), isFirstRun });
  const troubleshooter = createTroubleshooter({
    server, info, engineState: host.state, updates, system: `Windows ${os.release()}`,
    freeDisk: async () => { const { bavail, bsize } = await statfs(data); return bavail * bsize; },
  });
  const openLogs = () => { shell.openPath(logs); };
  /** With an update waiting to install as the app closes, that is what opens the app again. */
  const restart = () => {
    const waiting = updates?.state();
    if (waiting?.stage === 'ready' && waiting.mode !== 'ask') { updates.install(); return; }
    app.relaunch();
    quitSoon();
  };
  const desktopApi = createDesktopApi({ info, engineState: host.state, login, updates, whatsNew, troubleshooter, openLogs, restart, openWindow: () => windows?.show(), publish: createPublisher({ memory, serverUrl: config.url, earlierHosts: config.earlierHosts, logger }) });
  const gateway = createGateway({
    server, jar, engine: host.backend, waitForEngine: true, memory, info, desktopApi, logger,
    serveFile: createPages({ publicDir: path.join(VIEWER_DIR, 'public'), createStaticHandler }),
    validators: { views: validateViews, tours: validateTours },
  });

  // The windows open at once; recorders of this PC join the list when the engine is up.
  const port = await gateway.listen(memory.get('port') ?? 0);
  memory.set('port', port);
  const origin = `http://127.0.0.1:${port}`;
  const session = sessions.fromPartition(PARTITION);
  await session.cookies.set({ url: origin, name: TOKEN_COOKIE, value: gateway.token, httpOnly: true, sameSite: 'strict' });
  windows = createWindows({ electron: { BrowserWindow, Menu, screen, shell }, session, origin, memory, help: helpMenu({ troubleshooter, openLogs, restart }) });
  host.start().then(() => gateway.engineStarted()).catch((err) => logger.error(`Engine: ${err.message}`));
  windows.restore();
  updates?.start();
  app.on('second-instance', () => windows.focus());

  let isEnding = false;
  app.on('before-quit', (event) => {
    windows.keep();
    if (isEnding) { event.preventDefault(); return; }
    isEnding = true;
    event.preventDefault();
    updates?.stop();
    Promise.allSettled([gateway.close(), host.stop()]).then(async () => {
      server.close();
      const update = await updates?.atExit();
      if (update) spawn(update.file, update.args, { detached: true, stdio: 'ignore' }).unref();
    }).catch((err) => logger.error(`Closing: ${err.message}`)).finally(() => app.exit(0));
  });
  app.on('window-all-closed', () => app.quit());
}

app.setAppUserModelId('com.nvrviewer.desktop');
if (!app.requestSingleInstanceLock()) app.exit(0);
else {
  app.whenReady().then(start).catch((err) => {
    dialog.showErrorBox('NVR Viewer could not start', String(err?.message ?? err));
    app.exit(1);
  });
}
