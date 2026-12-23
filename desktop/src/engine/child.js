// The engine: the web app's own server, run as a second process on this PC for the recorders on its
// network. It gets its settings (with their secrets) in a message, so they are on no command line.
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const parent = process.parentPort;
let engine = null;

async function start({ viewerDir, env }) {
  Object.assign(process.env, env);
  const { startServer } = await import(pathToFileURL(path.join(viewerDir, 'src', 'server.js')).href);
  engine = await startServer();
  parent.postMessage({ type: 'ready', port: engine.port, mediaPid: engine.mediaPid });
}

parent.on('message', ({ data }) => {
  if (data?.type === 'start') {
    start(data).catch((err) => {
      parent.postMessage({ type: 'failed', reason: String(err?.message ?? err) });
      setTimeout(() => process.exit(1), 100);
    });
  }
  if (data?.type === 'stop') { if (engine) engine.shutdown(); else process.exit(0); }
});
