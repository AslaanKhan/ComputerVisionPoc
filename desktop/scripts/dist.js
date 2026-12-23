// Builds the installer: npm run dist. Puts together exactly what the app needs in build/stage, checks that
// nothing private or unneeded is in it, lets electron-builder make the installer, and writes release.json
// beside it: that folder is what the server offers for download (NVR_APP_DESKTOP_DIR).
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { cpSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, Platform } from 'electron-builder';
import { readServerConfig } from '../src/server-config.js';
import { hasSecurityFix, parseNotes, signNotes, signedNotes } from '../src/release-notes.js';
import { isSigned, signRelease } from '../src/release-signature.js';
import { missingIn, problemsIn } from './stage-check.js';

const DESKTOP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const VIEWER = path.join(DESKTOP, '..', 'nvr-viewer');
const STAGE = path.join(DESKTOP, 'build', 'stage');
const OUT = path.join(DESKTOP, 'dist');
/** The AI lab's models and libraries: the lab is not part of the app. */
const LEFT_OUT = new Set(['public/recordings-dev.html', ...['dfine', 'faces', 'ort', 'rfdetr', 'vision'].map((n) => `public/vendor/${n}`)]);
const { version } = JSON.parse(readFileSync(path.join(DESKTOP, 'package.json'), 'utf8'));
/** Signs releases. Never in git, on a server or in an installer: npm run update-key makes it. */
const SIGNING_KEY = process.env.NVR_UPDATE_KEY_FILE || path.join(homedir(), '.nvr-vm-secrets', 'desktop-update-key.pem');
const say = (text) => process.stdout.write(`${text}\n`);

function need(file, how) {
  if (!existsSync(file)) throw new Error(`${path.relative(DESKTOP, file)} is missing. ${how}`);
  return file;
}

function stageViewer() {
  const to = path.join(STAGE, 'viewer');
  rmSync(STAGE, { recursive: true, force: true });
  mkdirSync(path.join(to, 'bin'), { recursive: true });
  const isWanted = (source) => !LEFT_OUT.has(path.relative(VIEWER, source).replaceAll('\\', '/'));
  ['src', 'public'].forEach((name) => cpSync(path.join(VIEWER, name), path.join(to, name), { recursive: true, filter: isWanted }));
  ['package.json', 'package-lock.json'].forEach((name) => cpSync(path.join(VIEWER, name), path.join(to, name)));
  cpSync(need(path.join(VIEWER, 'bin', 'go2rtc.exe'), 'Run "npm run setup" in nvr-viewer.'), path.join(to, 'bin', 'go2rtc.exe'));
  // From the lock file, checked by npm; packages' own scripts do not run.
  execFileSync('npm ci --omit=dev --ignore-scripts --no-audit --no-fund', { cwd: to, stdio: 'inherit', shell: true });
}

const sha256Of = (file) => new Promise((resolve, reject) => {
  const hash = createHash('sha256');
  createReadStream(file).on('data', (d) => hash.update(d)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
});

const CONFIG = {
  appId: 'com.nvrviewer.desktop',
  productName: 'NVR Viewer',
  directories: { output: 'dist', buildResources: 'assets' },
  files: ['src/**/*', 'config/server.json', 'config/update-key.pub', 'config/release-notes.json', 'package.json'],
  // The engine is started from its files, and the web app reads its pages from disk.
  asar: false,
  extraResources: [
    { from: 'build/stage/viewer', to: 'viewer', filter: ['**/*'] },
    // electron-builder leaves a node_modules folder out unless it is named itself.
    { from: 'build/stage/viewer/node_modules', to: 'viewer/node_modules', filter: ['**/*'] },
    { from: 'vendor/ffmpeg', to: 'ffmpeg' },
    { from: 'licenses', to: 'licenses' },
  ],
  electronLanguages: ['en-US'],
  // The installed program is only this app: it cannot be used to run other scripts.
  electronFuses: { runAsNode: false, enableNodeOptionsEnvironmentVariable: false, enableNodeCliInspectArguments: false },
  win: { target: [{ target: 'nsis', arch: ['x64'] }], icon: 'assets/icon.png' },
  // For the person who installs it, without administrator rights; what they saved stays when it is removed.
  nsis: { oneClick: true, packElevateHelper: false, perMachine: false, deleteAppDataOnUninstall: false, artifactName: 'NVR-Viewer-Setup-${version}.${ext}', shortcutName: 'NVR Viewer' },
  publish: null,
};

const server = readServerConfig(need(path.join(DESKTOP, 'config', 'server.json'), 'It says which server this installer is for.'));
need(path.join(DESKTOP, 'vendor', 'ffmpeg', 'ffmpeg.exe'), 'Run "npm run setup".');
const signingKey = readFileSync(need(SIGNING_KEY, 'Run "npm run update-key" once, and keep a copy of that file somewhere safe.'), 'utf8');
const publicKey = readFileSync(need(path.join(DESKTOP, 'config', 'update-key.pub'), 'Run "npm run update-key".'), 'utf8');
const notes = JSON.stringify(parseNotes(readFileSync(need(path.join(DESKTOP, 'config', 'release-notes.json'), 'It says what is new in each version.'), 'utf8')));
if (JSON.parse(notes)[0]?.version !== version) throw new Error(`config/release-notes.json does not start with version ${version}: say what is new in it first.`);
say(`NVR Viewer ${version} for ${server.url}${hasSecurityFix(JSON.parse(notes).slice(0, 1)) ? ' (security fix)' : ''}`);
stageViewer();
const problems = problemsIn(STAGE);
if (problems.length) throw new Error(`Not built. These must not be in an installer:\n${problems.join('\n')}`);
rmSync(OUT, { recursive: true, force: true });
await build({ projectDir: DESKTOP, targets: Platform.WINDOWS.createTarget(), config: CONFIG });

const packed = path.join(OUT, 'win-unpacked', 'resources', 'viewer');
const missing = missingIn(path.join(STAGE, 'viewer'), packed);
if (missing.length) throw new Error(`The installer lacks ${missing.length} files the app needs, such as ${missing.slice(0, 3).join(', ')}`);

const file = readdirSync(OUT).find((name) => name.endsWith('.exe'));
const full = path.join(OUT, file);
const described = { version, file, size: statSync(full).size, sha256: await sha256Of(full) };
const release = { ...described, signature: signRelease(described, signingKey), notes, notesSignature: signNotes(version, notes, signingKey) };
if (!isSigned(release, publicKey) || !signedNotes(release, publicKey).length) throw new Error('The signing key does not belong to config/update-key.pub: installed apps would refuse this update.');
mkdirSync(path.join(OUT, 'release'), { recursive: true });
cpSync(full, path.join(OUT, 'release', file));
writeFileSync(path.join(OUT, 'release', 'release.json'), `${JSON.stringify(release, null, 2)}\n`);
say(`${file}: ${(release.size / 1024 / 1024).toFixed(0)} MB, SHA-256 ${release.sha256}`);
