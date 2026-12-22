#!/usr/bin/env node
// First run (spec §11.1): creates the first Super Admin's setup link.
//
//   docker compose exec nvr-viewer node scripts/bootstrap.js --email you@company.com --name "Your Name"
//
// One-time: refused once any platform staff exists. The link (valid 30 minutes) is printed to this
// terminal only. It is never logged and never emailed. Open it, set a password, then enrol TOTP.
//
// The work is done by src/platform/bootstrap.js. A script cannot name systemFor() (only the composition
// root may, test/db-system-callers.test.js), so the capability comes from the composition root's
// openBootstrap() once it exists; until then the script stops with a clear message.

import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const USAGE = 'Usage: node scripts/bootstrap.js --email you@company.com --name "Your Name"';

/**
 * Runs the command with a ready bootstrap service. Exported for the test.
 * @param {{ argv: string[], bootstrap: ReturnType<typeof import('../src/platform/bootstrap.js').createBootstrap>,
 *   stdout: { write: (s: string) => unknown }, stderr: { write: (s: string) => unknown } }} io
 * @returns {Promise<number>} the exit code
 */
export async function runBootstrapCli({ argv, bootstrap, stdout, stderr }) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: { email: { type: 'string' }, name: { type: 'string' } }, strict: true }));
  } catch {
    stderr.write(`${USAGE}\n`);
    return 2;
  }
  if (!values.email || !values.name) {
    stderr.write(`${USAGE}\n`);
    return 2;
  }
  try {
    const { link, expiresAt } = await bootstrap.prepare({ email: values.email, name: values.name });
    stdout.write(`Open this link within 30 minutes (until ${expiresAt}) to set your password and two-step sign-in:\n\n${link}\n\n`);
    stdout.write('It is shown only here. Do not paste it into a chat or a ticket.\n');
    return 0;
  } catch (err) {
    const code = err?.code ?? 'ERROR';
    const message = code === 'VALIDATION' ? 'The email or name is not valid.' : err?.message ?? 'Bootstrap failed.';
    stderr.write(`${code}: ${message}\n`);
    return 1;
  }
}

async function main() {
  // The composition root has no way yet to hand a script its capability (see the header).
  process.stderr.write('bootstrap: not wired yet: the composition root must provide openBootstrap() '
    + '(a system capability for src/platform/bootstrap.js and NVR_APP_PUBLIC_URL).\n');
  process.exitCode = 3;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
