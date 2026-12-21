// Offline dry run of p2enc.mjs: the test suite's fake dial-in recorder (loopback only, never the
// real recorder, never :7000) registers with p2enc.mjs on port 17007 and sends synthetic HEVC
// CPAV video inside each encrypted sub-link. Usage: node dryrun.mjs <log>
import { spawn } from 'node:child_process';
const T = 'file:///C:/Users/arsla/Desktop/New%20folder/nvr-viewer/test/helpers/';
const { createDialInRecorder } = await import(`${T}cpplus-dialin-mock.js`);
const { bcPieces, cpavPacket, MOCK_PIN } = await import(`${T}cpplus-mock.js`);

const PORT = 17007;
const child = spawn(process.execPath, ['p2enc.mjs', process.argv[2]], {
  cwd: new URL('.', import.meta.url), stdio: 'inherit',
  env: { ...process.env, NVR_USER: 'dry', NVR_PASS: 'dry-run-not-a-password', P2ENC_PORT: String(PORT), P2ENC_PIN: MOCK_PIN, P2ENC_HOLD_S: '10' },
});
await new Promise((r) => setTimeout(r, 800));
const nvr = createDialInRecorder({ port: PORT });
await nvr.register();
const key = Buffer.from('0000000140010c01000000014201010000000144010000000126010000', 'hex'); // VPS SPS PPS IDR
let frameNo = 0;
const timer = setInterval(() => {
  for (const [id, sub] of nvr.subs) {
    if (sub.secured && !sub.closed) nvr.push(id, bcPieces(cpavPacket({ frameNo: ++frameNo, data: key })));
  }
}, 40);
child.on('exit', (code) => { clearInterval(timer); nvr.close(); process.exit(code ?? 1); });
