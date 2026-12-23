// What must never be in an installer: recorder logins, keys, saved data, the vendors' SDKs, AI models.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const BAD_NAME = /(?:^|\/)(?:data|\.env[^/]*|nvrs\.json|go2rtc\.yaml|server-links\.json|test|.*\.(?:onnx|tflite|pem|key|pfx|p12|sqlite|dump|bak|log))$/i;
const BAD_FOLDER = /(?:^|\/)(?:dahua-netsdk|hikvision-sdk|dfine|faces|ort|rfdetr|vision)(?:\/|$)/i;
const PRIVATE_KEY = /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----\s+[A-Za-z0-9+/]{40}/;
const READ_BELOW = 1024 * 1024;

/** @param {string} root @returns {string[]} what is wrong, one line each */
export function problemsIn(root) {
  return readdirSync(root, { recursive: true }).map((name) => String(name).replaceAll('\\', '/')).filter((name) => {
    const inPackage = name.includes('node_modules/');
    if (!inPackage && (BAD_NAME.test(name) || /(?:^|\/)vendor\//.test(name) && BAD_FOLDER.test(name.slice(name.indexOf('vendor/'))))) return true;
    const stat = statSync(path.join(root, name));
    return stat.isFile() && stat.size < READ_BELOW && PRIVATE_KEY.test(readFileSync(path.join(root, name), 'latin1'));
  });
}

/** electron-builder drops these from every package: notes for its developers, nothing the program reads. */
const NOT_NEEDED = /node_modules\/.*(?:\.(?:md|markdown|d\.[cm]?ts|map|flow)|\/(?:test|tests|__tests__|example|examples|\.[^/]+)(?:\/.*)?)$/i;

/** Program files of `from` that did not arrive in `to`. @param {string} from @param {string} to @returns {string[]} */
export function missingIn(from, to) {
  return readdirSync(from, { recursive: true }).map((name) => String(name).replaceAll('\\', '/'))
    .filter((name) => /\.(?:[cm]?js|json|exe|html|css|wasm|woff2?)$/.test(name) && !NOT_NEEDED.test(name) && !existsSync(path.join(to, name)));
}
