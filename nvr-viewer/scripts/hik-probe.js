// Read-only check of a Hikvision / Prama NVR over ISAPI, for running on a machine that can
// reach the recorder. Prints a report to paste back. Only GET requests; nothing is changed.
//
//   NVR_PASSWORD='...' node scripts/hik-probe.js <host> [httpPort=80] [username=admin] [--https]
//
// The password is read from the NVR_PASSWORD environment variable so it stays out of the
// shell history and the process list. It is never printed. Logins are sent one at a time and
// the probe stops after a rejected password, so it cannot lock the NVR user.
import { createIsapiClient, IsapiError } from '../src/isapi/client.js';
import { hikvisionDriver } from '../src/drivers/hikvision.js';

const args = process.argv.slice(2);
const useHttps = args.includes('--https');
const [host, httpPortArg, username = 'admin'] = args.filter((a) => a !== '--https');
const httpPort = Number(httpPortArg || (useHttps ? 443 : 80));
const password = process.env.NVR_PASSWORD ?? '';

/** Read-only ISAPI paths that tell us about remote-access (ISUP / EHome) and ports. */
const EXTRA_PATHS = Object.freeze([
  '/ISAPI/System/Network/Ehome',
  '/ISAPI/System/Network/Ehome/capabilities',
  '/ISAPI/Security/adminAccesses',
  '/ISAPI/System/Network/EZVIZ',
]);

const out = (line = '') => process.stdout.write(`${line}\n`);

/** Masks the content of XML/JSON fields that look like secrets. @param {string} text @returns {string} */
const redact = (text) => text
  .replace(/<([\w:]*(?:key|password|passwd|secret)[\w:]*)>[^<]*<\/\1>/gi, '<$1>***</$1>')
  .replace(/("[^"]*(?:key|password|passwd|secret)[^"]*"\s*:\s*)"[^"]*"/gi, '$1"***"');

/** Trims whitespace between XML tags so the report stays readable. @param {string} text */
const compact = (text) => text.replace(/>\s+</g, '><').trim();

async function section(title, task) {
  out(`--- ${title} ---`);
  try {
    await task();
  } catch (err) {
    const code = err instanceof IsapiError ? err.code : 'ERROR';
    out(`  ${code}: ${err.message}`);
    if (code === 'AUTH_FAILED') {
      out('Stopping: the NVR rejected the login. Check the username and password before trying again.');
      process.exit(1);
    }
  }
}

async function main() {
  if (!host || !password) {
    out("Usage: NVR_PASSWORD='...' node scripts/hik-probe.js <host> [httpPort] [username] [--https]");
    process.exit(2);
  }
  const client = createIsapiClient({ host, httpPort, useHttps, username, password, timeoutMs: 15_000 });
  out(`Hikvision ISAPI probe: ${client.baseUrl} as "${username}" (read-only)`);

  await section('Device info', async () => {
    const info = await hikvisionDriver.testConnection(client);
    for (const [k, v] of Object.entries(info)) if (v) out(`  ${k}: ${v}`);
  });

  await section('Cameras', async () => {
    const cameras = await hikvisionDriver.listCameras(client);
    out(`  ${cameras.length} camera(s)`);
    for (const c of cameras) {
      const fmt = (s) => [s.id, s.codec, s.width && s.height ? `${s.width}x${s.height}` : ''].filter(Boolean).join(' ');
      out(`  #${c.cameraNo} "${c.name}" ip=${c.ipAddress || '-'} online=${c.online} main=[${fmt(c.main)}] sub=[${fmt(c.sub)}]`);
    }
  });

  await section('Disks and clock', async () => {
    const { disks, time } = await hikvisionDriver.getOverview(client);
    out(`  disks: ${disks ? JSON.stringify(disks) : 'not readable'}`);
    out(`  time: ${time ? JSON.stringify(time) : 'not readable'}`);
  });

  for (const path of EXTRA_PATHS) {
    await section(path, async () => {
      const res = await client.get(path);
      out(`  ${compact(redact(res.body.toString('utf8'))).slice(0, 2500)}`);
    });
  }

  await section('Network capabilities (remote-access related lines)', async () => {
    const res = await client.get('/ISAPI/System/Network/capabilities');
    const text = compact(redact(res.body.toString('utf8')));
    const hits = text.match(/<[^>]*(?:ehome|isup|ezviz|platform|hik)[^>]*>[^<]*/gi) ?? [];
    out(hits.length ? `  ${hits.join('\n  ')}` : '  (no ISUP/EHome/EZVIZ entries)');
  });

  out('--- done ---');
}

main().catch((err) => {
  out(`FAILED: ${err.message}`);
  process.exit(1);
});
