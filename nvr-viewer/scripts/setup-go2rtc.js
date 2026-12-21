// Downloads the go2rtc media server (MIT, github.com/AlexxIT/go2rtc) into ./bin.
// Pin a release with GO2RTC_VERSION=v1.9.x; defaults to the latest release.
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from '../src/config.js';
import { logger } from '../src/logger.js';

const ASSETS = Object.freeze({
  'win32-x64': 'go2rtc_win64.zip',
  'win32-arm64': 'go2rtc_win_arm64.zip',
  'linux-x64': 'go2rtc_linux_amd64',
  'linux-arm64': 'go2rtc_linux_arm64',
  'darwin-x64': 'go2rtc_mac_amd64.zip',
  'darwin-arm64': 'go2rtc_mac_arm64.zip',
});

const binDir = path.join(ROOT_DIR, 'bin');
const binName = process.platform === 'win32' ? 'go2rtc.exe' : 'go2rtc';
const target = path.join(binDir, binName);

/** Release archives name the binary per platform (e.g. go2rtc_windows_amd64.exe); give it the fixed name. */
async function renameExtracted() {
  if (existsSync(target)) return;
  const found = (await readdir(binDir)).find((f) => /^go2rtc[\w.-]*?(\.exe)?$/i.test(f) && !f.endsWith('.zip'));
  if (found) await rename(path.join(binDir, found), target);
}

async function main() {
  const asset = ASSETS[`${process.platform}-${process.arch}`];
  if (!asset) throw new Error(`No go2rtc build for ${process.platform}-${process.arch}; download it manually into ${binDir}`);

  const version = process.env.GO2RTC_VERSION;
  const url = version
    ? `https://github.com/AlexxIT/go2rtc/releases/download/${version}/${asset}`
    : `https://github.com/AlexxIT/go2rtc/releases/latest/download/${asset}`;

  logger.info(`Downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  await mkdir(binDir, { recursive: true });

  const downloaded = path.join(binDir, asset);
  await writeFile(downloaded, Buffer.from(await res.arrayBuffer()));

  if (asset.endsWith('.zip')) {
    // On Windows use the system bsdtar: it reads zip files, and a Git Bash tar earlier on PATH
    // would mistake "C:" for a remote host.
    const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    execFileSync(tar, ['-xf', downloaded, '-C', binDir]);
    await rm(downloaded);
    await renameExtracted();
  } else {
    await rm(target, { force: true });
    await writeFile(target, await readFile(downloaded));
    await rm(downloaded);
  }
  if (!existsSync(target)) throw new Error(`Expected ${target} after extracting ${asset}`);
  if (process.platform !== 'win32') await chmod(target, 0o755);
  logger.info(`go2rtc installed at ${target}`);
}

main().catch((err) => {
  logger.error(err.message);
  process.exit(1);
});
