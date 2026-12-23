// Settings › "Desktop app": where people signed in on the website get the Windows app.
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { desktopApi } from './desktop-api.js';

const MB = 1024 * 1024;

/** @param {typeof desktopApi} [client] @returns {Promise<HTMLElement|null>} null when this server offers no app */
export async function desktopDownload(client = desktopApi) {
  const release = await client.release().catch(() => null);
  if (!release) return null;
  return el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'settings-desktop-title' } }, [
    el('div', { className: 'home-block-head' }, [el('h2', { text: 'Desktop app', attrs: { id: 'settings-desktop-title' } })]),
    el('p', { className: 'muted', text: 'The same screens in their own windows, on several monitors. Recorders on your own network play straight to the PC and can be added there. Sign in with the same email and password.' }),
    el('div', { className: 'settings-row' }, [
      el('a', { className: 'btn btn-primary btn-sm', attrs: { href: 'api/desktop-app/download', download: '' } }, [icon('download-simple', { size: 14 }), 'Download desktop app']),
      el('span', { className: 'muted', text: `For Windows 10 and 11 · version ${release.version} · ${Math.round(release.size / MB)} MB` }),
    ]),
    el('p', { className: 'muted', text: 'Windows may say the publisher is unknown. Choose “More info”, then “Run anyway”.' }),
  ]);
}
