// Downloads ffmpeg for Windows (Gyan Doshi's "essentials" build, GPL) into vendor/ffmpeg: one fixed
// release, checked against its SHA-256. Its licence and readme go into the installer beside it.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = '9.1';
const SHA256 = 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd';
const NAME = `ffmpeg-${VERSION}-essentials_build`;
const URL_ZIP = `https://github.com/GyanD/codexffmpeg/releases/download/${VERSION}/${NAME}.zip`;
const target = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'vendor', 'ffmpeg');

if (existsSync(path.join(target, 'ffmpeg.exe'))) {
  process.stdout.write('ffmpeg is already there.\n');
} else {
  process.stdout.write(`Downloading ${URL_ZIP}\n`);
  const res = await fetch(URL_ZIP);
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  const zip = Buffer.from(await res.arrayBuffer());
  const got = createHash('sha256').update(zip).digest('hex');
  if (got !== SHA256) throw new Error(`The download is not the expected file (SHA-256 ${got}). Nothing was unpacked.`);
  const work = mkdtempSync(path.join(tmpdir(), 'nvr-ffmpeg-'));
  try {
    const file = path.join(work, 'ffmpeg.zip');
    writeFileSync(file, zip);
    // The system's own tar reads zip files; one from Git Bash would take "C:" for another computer.
    execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', file, '-C', work]);
    mkdirSync(target, { recursive: true });
    cpSync(path.join(work, NAME, 'bin', 'ffmpeg.exe'), path.join(target, 'ffmpeg.exe'));
    ['LICENSE', 'README.txt'].forEach((name) => cpSync(path.join(work, NAME, name), path.join(target, name)));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  process.stdout.write(`ffmpeg ${VERSION} is in ${target}\n`);
}
