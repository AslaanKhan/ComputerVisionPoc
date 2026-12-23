// Draws assets/icon.png (the mark in the app's corner) with Electron: electron scripts/make-icon.js
import { app, BrowserWindow } from 'electron';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SIZE = 512;
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.whenReady().then(async () => {
  const { ICONS } = await import(pathToFileURL(path.join(HERE, '..', '..', 'nvr-viewer', 'public', 'js', 'icons.js')).href).catch(() => ({}));
  const mark = ICONS?.['video-camera'] ?? '<path d="M251.77,73a8,8,0,0,0-8.21.39L208,97.05V72a16,16,0,0,0-16-16H32A16,16,0,0,0,16,72V184a16,16,0,0,0,16,16H192a16,16,0,0,0,16-16V159l35.56,23.71A8,8,0,0,0,248,184a8,8,0,0,0,8-8V80A8,8,0,0,0,251.77,73ZM192,184H32V72H192V184Zm48-22.95-32-21.33V116.28L240,95Z"/>';
  const win = new BrowserWindow({ width: SIZE, height: SIZE, show: false, frame: false, transparent: true, useContentSize: true, webPreferences: { offscreen: true } });
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 256 256"><rect x="8" y="8" width="240" height="240" rx="52" fill="#f47a3a"/><g transform="translate(128 128) scale(.68) translate(-136 -128)" fill="#1b130d" stroke="#1b130d" stroke-width="6">${mark}</g></svg>`;
  await win.loadURL(`data:text/html,${encodeURIComponent(`<style>*{margin:0}body{background:transparent;overflow:hidden}</style>${svg}`)}`);
  await new Promise((r) => { setTimeout(r, 500); });
  writeFileSync(path.join(HERE, '..', 'assets', 'icon.png'), (await win.webContents.capturePage()).toPNG());
  app.exit(0);
});
