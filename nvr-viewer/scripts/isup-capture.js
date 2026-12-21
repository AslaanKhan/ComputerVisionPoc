// Passive capture of Hikvision ISUP (EHome) registration traffic, for building the ISUP 5.0
// handshake. Listens on TCP and UDP (default 7660), never answers, and logs every packet
// as a timestamped hex + ASCII dump. Devices keep retrying registration, so one run collects
// many samples. Run: node scripts/isup-capture.js [port=7660]
import net from 'node:net';
import dgram from 'node:dgram';

const PORT = Number(process.argv[2] || 7660);
const MAX_DUMP = 1024;

const out = (line) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);

/** Hex + ASCII dump, 16 bytes per row. @param {Buffer} buf @returns {string} */
function dump(buf) {
  const rows = [];
  const shown = buf.subarray(0, MAX_DUMP);
  for (let i = 0; i < shown.length; i += 16) {
    const chunk = shown.subarray(i, i + 16);
    const hex = [...chunk].map((b) => b.toString(16).padStart(2, '0')).join(' ');
    const asc = [...chunk].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('');
    rows.push(`    ${i.toString(16).padStart(4, '0')}  ${hex.padEnd(47)}  ${asc}`);
  }
  if (buf.length > MAX_DUMP) rows.push(`    ... ${buf.length - MAX_DUMP} more bytes`);
  return rows.join('\n');
}

let conn = 0;
net.createServer((socket) => {
  const id = ++conn;
  const from = `${socket.remoteAddress}:${socket.remotePort}`;
  let total = 0;
  out(`TCP #${id} connect from ${from}`);
  socket.on('data', (d) => {
    total += d.length;
    out(`TCP #${id} <- ${d.length}B\n${dump(d)}`);
  });
  socket.on('error', (e) => out(`TCP #${id} error ${e.message}`));
  socket.on('close', () => out(`TCP #${id} closed (${total}B received)`));
  socket.setTimeout(60_000, () => socket.destroy());
}).listen(PORT, '0.0.0.0', () => out(`ISUP capture listening on TCP ${PORT}`));

const udp = dgram.createSocket('udp4');
udp.on('message', (msg, rinfo) => out(`UDP <- ${rinfo.address}:${rinfo.port} ${msg.length}B\n${dump(msg)}`));
udp.on('error', (e) => out(`UDP error ${e.message}`));
udp.bind(PORT, '0.0.0.0', () => out(`ISUP capture listening on UDP ${PORT}`));
