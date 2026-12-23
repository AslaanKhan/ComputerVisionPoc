// Makes the key that signs updates: npm run update-key, once ever. The private half goes to the person's own
// folder (dist.js reads it there); the public half goes into the app. Installed apps accept only updates
// signed with this key, so it is never replaced and a lost one means installing the app again by hand.
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const secret = process.env.NVR_UPDATE_KEY_FILE || path.join(homedir(), '.nvr-vm-secrets', 'desktop-update-key.pem');
const open = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'config', 'update-key.pub');
if (existsSync(secret) || existsSync(open)) throw new Error(`There is a key already (${existsSync(secret) ? secret : open}). It is not replaced: installed apps trust only that one.`);
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
mkdirSync(path.dirname(secret), { recursive: true });
writeFileSync(secret, privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 });
writeFileSync(open, publicKey.export({ type: 'spki', format: 'pem' }), { flag: 'wx' });
process.stdout.write(`Made. Keep a copy of ${secret} somewhere safe; it is not shown here.\n`);
