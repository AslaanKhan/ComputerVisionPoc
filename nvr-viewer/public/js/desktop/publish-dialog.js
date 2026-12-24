// The "Watch from anywhere" window: says what the recorder is connected to now and what will change,
// changes it only when the person agrees, then follows the recorder until it is connected.
import { api } from '../api.js';
import { el, facts } from '../dom.js';
import { icon } from '../icons.js';
import { oneAtATime, uniqueId } from '../dialog-helpers.js';
import { desktopApi } from './desktop-api.js';
import { blockedReason, changeLines, hikConnectAfter, nowLines, shortFingerprint } from './publish-model.js';

const POLL_MS = 4000;
/** After this long the window stops asking; the recorder may still connect later. */
const GIVE_UP_MS = 5 * 60_000;
/** Why the server's entry can't be removed by this person now; the recorder itself still can be put back. */
const ENTRY_PROBLEMS = new Set(['OTHER_ORG', 'PERMISSION_DENIED']);
const gate = oneAtATime();

const para = (text, className = 'confirm-text') => el('p', { className, text });
const list = (lines) => el('ul', { className: 'publish-list' }, lines.map((text) => el('li', { text })));
const button = (text, className, onClick, attrs = {}) => el('button', { className: `btn ${className}`, text, attrs: { type: 'button', ...attrs }, on: { click: onClick } });
const working = (text) => el('p', { className: 'publish-working', attrs: { role: 'status' } }, [el('span', { className: 'add-spinner', attrs: { 'aria-hidden': 'true' } }), el('span', { text })]);
const problem = (text) => el('p', { className: 'notice error', attrs: { role: 'alert' }, text });

function field(label, attrs) {
  const id = uniqueId('publish-field');
  const input = el('input', { attrs: { id, autocomplete: 'off', spellcheck: 'false', ...attrs } });
  return { input, node: el('div', { className: 'field' }, [el('label', { text: label, attrs: { for: id } }), input]) };
}

/**
 * @param {{ id: string, name: string }} recorder  the one on this PC
 * @param {{ onChanged?: () => void, client?: typeof desktopApi, serverApi?: Pick<typeof api, 'approveCertificate'> }} [deps]
 *   onChanged: the recorder list should be read again
 * @returns {Promise<void>} once the window is closed
 */
export function openPublish(recorder, { onChanged = () => {}, client = desktopApi, serverApi = api } = {}) {
  return gate(() => new Promise((resolve) => {
    const titleId = uniqueId('publish-title');
    const body = el('div', { className: 'publish-body' });
    const actions = el('div', { className: 'dialog-actions' });
    const dialog = el('dialog', { className: 'confirm-dialog publish-dialog', attrs: { 'aria-labelledby': titleId } }, [
      el('div', { className: 'dialog-body' }, [el('h2', { text: `Watch ${recorder.name} from anywhere`, attrs: { id: titleId } }), body, actions]),
    ]);
    let isOpen = true;
    const show = (nodes, buttons) => { if (isOpen) { body.replaceChildren(...nodes); actions.replaceChildren(...buttons); } };
    const close = () => dialog.close();
    const closeButton = (text = 'Close') => button(text, 'btn-quiet', close);

    async function start() {
      show([working('Reading what the recorder is connected to now. This changes nothing.')], [closeButton('Cancel')]);
      try {
        const seen = await client.connection(recorder.id);
        if (seen.before) showConnected(seen); else if (seen.unfinished) showUnfinished(); else showOffer(seen);
      } catch (err) {
        show([problem(err.message)], [closeButton(), button('Try again', 'btn-primary', start)]);
      }
    }

    function showOffer(seen, message = '') {
      const blocked = blockedReason(seen);
      const nowBlock = [el('h3', { text: 'Connected now' }), facts(nowLines(seen).map(({ label, value }) => [label, value]))];
      if (blocked) { show([...nowBlock, para(blocked)], [closeButton()]); return; }
      const login = seen.kind === 'autoConnect' ? { user: field('Recorder user name', { maxlength: '32' }), pass: field('Recorder password', { type: 'password', maxlength: '64', autocomplete: 'new-password' }) } : null;
      const agree = el('input', { attrs: { type: 'checkbox' } });
      const go = button('Connect to our server', 'btn-primary', () => connect(seen, login), { disabled: '' });
      const sync = () => { go.disabled = !agree.checked || Boolean(login && !(login.user.input.value.trim() && login.pass.input.value)); };
      [agree, login?.user.input, login?.pass.input].filter(Boolean).forEach((input) => input.addEventListener('input', sync));
      show([
        ...(message ? [problem(message)] : []),
        para('The recorder connects to our server by itself, so people you allow can watch it away from this network. Nothing has to be opened on your router.'),
        ...nowBlock,
        el('h3', { text: 'What changes' }), list(changeLines(seen)),
        para("The recorder's user must be allowed to change its settings; its admin user is.", 'muted'),
        ...(login ? [el('div', { className: 'form-grid' }, [login.user.node, login.pass.node])] : []),
        el('label', { className: 'check' }, [agree, el('span', { text: "I agree to change this recorder's settings" })]),
      ], [closeButton('Cancel'), go]);
    }

    async function connect(seen, login) {
      show([working('Saving the settings from before, then connecting the recorder. Keep this window open.')], []);
      try {
        const done = await client.connect(recorder.id, login ? { username: login.user.input.value.trim(), password: login.pass.input.value } : {});
        onChanged();
        if (done?.needsRestart) showRestart(seen.hikConnect); else follow(seen.hikConnect);
      } catch (err) {
        onChanged();
        const now = await client.connection(recorder.id).catch(() => null);
        if (now?.unfinished) showUnfinished(err.message);
        else if (now && !now.before) showOffer(now, err.message);
        else show([problem(err.message)], [closeButton(), putBackButton()]);
      }
    }

    /** Some recorders use the new settings only after a restart, which is the person's to choose. */
    function showRestart(hikBefore, message = '') {
      show([
        ...(message ? [problem(message)] : []),
        para('The recorder has its new settings, but it uses them only after a restart.'),
        para('A restart takes two or three minutes. The recorder does not record and shows no video in that time.'),
      ], [putBackButton(), closeButton('Later'), button('Restart it now', 'btn-primary', () => restart(() => follow(hikBefore, Date.now(), 'The recorder is restarting. It connects by itself when it is back, usually within three minutes.'), (text) => showRestart(hikBefore, text)))]);
    }
    async function restart(next, failed) {
      show([working('Telling the recorder to restart…')], []);
      try { await client.restartRecorder(recorder.id); } catch (err) { failed(err.message); return; }
      next();
    }

    /** Asks how far it is until the recorder is connected, the window closes or it takes too long. */
    async function follow(hikBefore, startedAt = Date.now(), text = 'The recorder has its new settings. Waiting for it to connect; this usually takes a minute or two.') {
      if (!isOpen) return;
      const got = await client.connectionProgress(recorder.id).catch(() => null);
      if (!isOpen) return;
      if (got?.stage === 'connected') { finish(hikBefore); return; }
      if (got?.stage === 'certificate') { askCertificate(got, hikBefore); return; }
      if (Date.now() - startedAt > GIVE_UP_MS) {
        show([para("The recorder hasn't connected yet. It may still do so: some take longer, or must be restarted. Check that this network lets the recorder reach the internet.")], [putBackButton(), closeButton(), button('Keep waiting', 'btn-primary', () => follow(hikBefore))]);
        return;
      }
      show([working(text)], [closeButton()]);
      setTimeout(() => follow(hikBefore, startedAt, text), POLL_MS);
    }

    function askCertificate({ serverId, waiting }, hikBefore) {
      const approve = async (fingerprint) => {
        show([working('Approving…')], []);
        try { await serverApi.approveCertificate(serverId, fingerprint); follow(hikBefore); } catch (err) { show([problem(err.message)], [closeButton(), button('Try again', 'btn-primary', () => follow(hikBefore))]); }
      };
      show([
        para('A recorder reached our server with this ID. Approve it so our server signs in to it. It should come from the internet address of the place you are in now.'),
        ...waiting.map((w) => el('div', { className: 'publish-candidate' }, [
          facts([['Comes from', w.ip || 'unknown'], ['Certificate', shortFingerprint(w.fingerprint)]]),
          button('Approve', 'btn-primary btn-sm', () => approve(w.fingerprint)),
        ])),
      ], [putBackButton(), closeButton()]);
    }

    async function finish(hikBefore) {
      onChanged();
      const after = await client.connection(recorder.id).catch(() => null);
      const hik = hikConnectAfter(hikBefore, after?.hikConnect ?? null);
      show([
        el('p', { className: 'home-ok' }, [icon('check-circle', { size: 16 }), 'Connected to our server']),
        para('On this network the video still comes straight from the recorder. Everywhere else it comes through our server. Give people access under Settings, as for any recorder.'),
        ...(hik ? [para(hik)] : []),
      ], [button('Done', 'btn-primary', close)]);
    }

    function showConnected(seen) {
      if (seen.before.needsRestart && seen.now.connected !== true) { showRestart(seen.hikConnect); return; }
      const from = seen.before.enabled && seen.before.address ? `It was connected to ${seen.before.address}${seen.before.port ? `:${seen.before.port}` : ''} before.` : 'The connection was off before.';
      show([facts(nowLines(seen).map(({ label, value }) => [label, value])), para(from)], [putBackButton(), closeButton(), ...(seen.serverId ? [button('Check the connection', 'btn-primary', () => follow(seen.hikConnect))] : [])]);
    }

    /** The recorder has its own settings, but the entry made for it is still on our server. */
    function showUnfinished(message = '') {
      show([...(message ? [problem(message)] : []), para('The recorder has its earlier settings, but it is still listed on our server, where it no longer connects. Remove it there to finish.')],
        [closeButton(), button('Finish removing', 'btn-primary', () => putBack())]);
    }

    const putBackButton = () => button('Put it back…', 'btn-quiet', askPutBack);
    function askPutBack() {
      show([para("The recorder gets its earlier connection settings back, and it leaves our server for everyone who watches it there. It stays on this PC. A Hikvision recorder that used ISUP with another service may need that service's key typed in again.")],
        [closeButton('Cancel'), button('Put it back', 'btn-danger', () => putBack())]);
    }
    async function putBack(options = {}) {
      show([working('Putting the earlier settings back…')], []);
      try {
        const done = await client.putBack(recorder.id, options);
        onChanged();
        showBack(options, done?.needsRestart === true);
      } catch (err) {
        const only = ENTRY_PROBLEMS.has(err.code) ? button('Put back the recorder only', 'btn-quiet', () => putBack({ recorderOnly: true })) : null;
        show([problem(err.message)], [closeButton(), only, button('Try again', 'btn-primary', () => putBack(options))].filter(Boolean));
      }
    }
    function showBack(options, needsRestart, message = '') {
      show([
        ...(message ? [problem(message)] : []),
        el('p', { className: 'home-ok' }, [icon('check-circle', { size: 16 }), 'The recorder has its earlier settings again']),
        ...(options.recorderOnly ? [para('It is still listed on our server. Someone who manages recorders there can remove it.')] : []),
        ...(needsRestart ? [para('It uses them only after a restart, which takes two or three minutes. It does not record in that time.')] : []),
      ], needsRestart
        ? [closeButton('Later'), button('Restart it now', 'btn-primary', () => restart(() => show([para('The recorder is restarting. It is back in two or three minutes.')], [button('Done', 'btn-primary', close)]), (text) => showBack(options, true, text)))]
        : [button('Done', 'btn-primary', close)]);
    }

    dialog.addEventListener('close', () => { isOpen = false; dialog.remove(); resolve(); });
    document.body.append(dialog);
    dialog.showModal();
    start();
  }));
}
