// Runs the desktop tests with the viewer's network guard: no test can reach a real recorder or server.
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const guard = pathToFileURL(path.join(here, '..', '..', 'nvr-viewer', 'test', 'helpers', 'network-guard.js')).href;
const asked = process.argv.slice(2);
const files = asked.length ? asked : readdirSync(here).filter((f) => f.endsWith('.test.js')).sort().map((f) => path.join(here, f));
const env = { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${guard}`.trim() };
spawn(process.execPath, ['--test', '--test-timeout=20000', ...files], { stdio: 'inherit', env }).on('exit', (code, signal) => process.exit(signal ? 1 : code ?? 1));
