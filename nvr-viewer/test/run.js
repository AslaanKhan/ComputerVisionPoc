// Runs the test suite with the network guard loaded in every test process (node --test runs each
// file in its own process, and only the environment reaches them). See helpers/network-guard.js.
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const guard = pathToFileURL(path.join(here, 'helpers', 'network-guard.js')).href;
const files = process.argv.length > 2
  ? process.argv.slice(2)
  : readdirSync(here).filter((f) => f.endsWith('.test.js')).sort().map((f) => path.join('test', f));

const env = { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${guard}`.trim() };
const child = spawn(process.execPath, ['--test', ...files], { stdio: 'inherit', env });
child.on('exit', (code, signal) => process.exit(signal ? 1 : code ?? 1));
