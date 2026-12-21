// Quick check of the CP Plus private-protocol session against a reachable NVR.
//   node scripts/cpplus-probe.js <host> <port> <user> <pass>
// Reads device info, channels and camera state, runs one keepAlive, then exits.
import { connectDirect } from '../src/cpplus/session.js';

const [host = '192.168.1.5', port = '25001', user = 'admin', pass = ''] = process.argv.slice(2);

async function main() {
  const session = await connectDirect({ host, port: Number(port) });
  process.stdout.write(`TLS session up to ${host}:${port}\n`);
  const { session: sid } = await session.login(user, pass);
  process.stdout.write(`login OK, session=${sid}\n`);

  const hw = await session.rpc('magicBox.getHardwareVersion');
  process.stdout.write(`hardware: ${JSON.stringify(hw.params)}\n`);
  const state = await session.rpc('LogicDeviceManager.getCameraState', { uniqueChannels: [0, 1, 2, 3] });
  process.stdout.write(`camera state: ${JSON.stringify(state.params)}\n`);
  const remote = await session.rpc('configManager.getConfig', { name: 'RemoteChannel' });
  process.stdout.write(`remote channels: ${JSON.stringify(remote.params).slice(0, 400)}\n`);

  const alive = await session.rpc('global.keepAlive', { timeout: 300, active: false });
  process.stdout.write(`keepAlive: ${JSON.stringify(alive.params ?? alive.result)}\n`);

  session.close();
  process.stdout.write('done\n');
  process.exit(0);
}

main().catch((err) => {
  process.stderr.write(`FAILED: ${err.code ?? ''} ${err.message}\n`);
  process.exit(1);
});
