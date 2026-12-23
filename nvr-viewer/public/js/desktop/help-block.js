// "Help" in the desktop app: it checks itself and says what to do, and answers the common questions. Also
// offered on the sign-in page, where a person without a connection is stuck.
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { contentDialog } from '../ui-kit.js';
import { desktopApi } from './desktop-api.js';

/** The usual questions, in the words people use. */
export const QUESTIONS = Object.freeze([
  ['A camera is black or keeps loading', 'Wait half a minute: the first picture can take a while. Then choose Refresh. If one camera stays black, look at the recorder itself. If all of them do, choose “Find out what is wrong”.'],
  ['A recorder on this network can\'t be reached', 'Check that this PC is on the same network as the recorder and that the recorder is on. If its password was changed, open Settings, choose Edit beside the recorder and type the new one. If its address changed, search for it again with “Add recorder or camera”.'],
  ['I can\'t sign in', 'Use the same email and password as on the website. If the code from your phone is refused, the clock of this PC or phone may be wrong. “Forgot password” on the sign-in page sends a new link; an owner of your organisation can also give you one.'],
  ['A page is empty or looks wrong', 'Press F5 or choose Refresh. If it stays, choose Restart the app. Nothing you saved is lost.'],
  ['An update doesn\'t install', 'Close the app and open it again, then choose “Install and restart” under Updates. A virus scanner may need to be told to allow NVR Viewer. You never have to remove the app first.'],
  ['Windows warns about the app', 'Windows can show “unknown publisher” the first time it is installed. Only use the installer from your own NVR Viewer website. Later updates are checked by the app itself.'],
]);

const button = (text, iconName, onClick, className = 'btn btn-sm') => el('button', { className, attrs: { type: 'button' }, on: { click: onClick } }, [icon(iconName, { size: 14 }), el('span', { text })]);

/** One thing that was checked. @param {{ ok: boolean, title: string, detail: string, fix: string }} c */
const checkRow = (c) => el('li', { className: c.ok ? 'is-ok' : 'is-wrong' }, [
  icon(c.ok ? 'check-circle' : 'warning', { size: 18, label: c.ok ? 'Working' : 'Problem' }),
  el('div', {}, [el('strong', { text: c.title }), c.detail ? el('p', { className: 'muted', text: c.detail }) : null, c.fix ? el('p', { text: c.fix }) : null].filter(Boolean)),
]);

/**
 * @param {{ client?: typeof desktopApi, reload?: () => void, copy?: (text: string) => Promise<void> }} [deps]
 * @returns {HTMLElement}
 */
export function helpBody({ client = desktopApi, reload = () => location.reload(), copy = (text) => navigator.clipboard.writeText(text) } = {}) {
  const status = el('p', { className: 'muted', attrs: { role: 'status' } });
  const results = el('ul', { className: 'app-checks', attrs: { hidden: '' } });
  let report = '';
  const attempt = (fn) => async () => { try { await fn(); } catch (err) { status.textContent = err.message; } };
  const copyButton = button('Copy for support', 'copy', attempt(async () => { await copy(report); status.textContent = 'Copied. Paste it in your message to support. It holds no passwords and no names.'; }));
  copyButton.hidden = true;
  const check = attempt(async () => {
    status.textContent = 'Checking…';
    const got = await client.check();
    const wrong = got.checks.filter((c) => !c.ok);
    report = got.report;
    results.replaceChildren(...[...wrong, ...got.checks.filter((c) => c.ok)].map(checkRow));
    results.hidden = false;
    copyButton.hidden = false;
    status.textContent = wrong.length ? `${wrong.length === 1 ? 'One thing needs' : `${wrong.length} things need`} attention.` : 'Everything the app can check is working.';
  });
  return el('div', { className: 'app-help' }, [
    el('div', { className: 'settings-row' }, [
      button('Find out what is wrong', 'lifebuoy', check, 'btn btn-primary btn-sm'),
      button('Refresh', 'arrows-clockwise', reload),
      button('Restart the app', 'arrow-counter-clockwise', attempt(client.restart)),
      button('Open log files', 'scroll', attempt(client.openLogs)), copyButton,
    ]),
    status, results,
    ...QUESTIONS.map(([question, answer]) => el('details', {}, [el('summary', { text: question }), el('p', { text: answer })])),
    el('p', { className: 'muted', text: 'Keys: F5 or Ctrl+R refreshes, F1 finds out what is wrong, Alt shows the menu.' }),
  ]);
}

/** Settings › "Help". */
export const helpBlock = (deps) => el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'settings-help-title' } }, [
  el('div', { className: 'home-block-head' }, [el('h2', { text: 'Help and troubleshooting', attrs: { id: 'settings-help-title' } })]), helpBody(deps),
]);

/** The link under the sign-in form, in the app only. */
export const helpLink = () => el('button', {
  className: 'auth-link app-help-link', text: 'Something isn\'t working?', attrs: { type: 'button' },
  on: { click: () => contentDialog({ title: 'Help and troubleshooting', body: helpBody() }) },
});
