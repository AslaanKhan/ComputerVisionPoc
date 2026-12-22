/**
 * Handing a recorder to another organisation (spec §16.5, T7.7): an integrator gives one to a customer org,
 * or platform staff move one between orgs. The choices come from GET /api/nvrs/:id/transfer-targets (only
 * places the move would accept); the move is POST /api/nvrs/:id/transfer. It cannot be undone from here, so
 * the dialog says what goes and what the organisation loses, and asks for a tick before it moves.
 */
import { el } from '../dom.js';
import { uniqueId } from '../dialog-helpers.js';
import { formDialog } from './org-dialog.js';

/** The page shows the button when the person may manage the recorder and either path is open. */
export const canHandOver = (caps, recorder) => Boolean(recorder?.uuid)
  && caps.can('recorders.manage', { nvrId: recorder.id })
  && (caps.feature('integrator.transfer') || caps.can('platform.orgs.manage'));

/** Why nothing is offered: no plan feature, or no customer org where the person manages a site. */
export function noTargetsWords(answer) {
  if (answer?.inPlan === false) return 'Your plan does not include handing recorders to other organisations.';
  return 'There is nowhere to hand it to. You can hand a recorder to an active customer of yours if you manage customers '
    + 'here, or if you manage recorders on one of its sites. Ask an Owner here for that right, then try again.';
}

/**
 * The person's words for a refused move.
 * @param {{ code?: string, message?: string, details?: Record<string, any> }} err
 * @param {string} orgName the organisation it was going to
 */
export function transferErrorMessage(err, orgName) {
  switch (err?.code) {
    case 'NOT_IN_PLAN': return 'Your plan does not include handing recorders to other organisations.';
    case 'LIMIT_REACHED': {
      const limit = err.details?.limit;
      return `${orgName} already has ${typeof limit === 'number' ? limit === 1 ? '1 recorder' : `${limit} recorders` : 'as many recorders as its plan allows'}, `
        + 'the most its plan allows. Nothing was moved.';
    }
    case 'STALE': return 'The recorder changed while it was being moved. Nothing was moved; try again.';
    case 'NOT_FOUND':
    case 'PERMISSION_DENIED':
      return `You need to be able to manage recorders on that site of ${orgName}. Nothing was moved.`;
    default: return err?.message || 'That didn\'t work. Try again.';
  }
}

/** What moved, in a sentence for the page's message line. */
export function movedWords(label, orgName, siteName, result) {
  const m = result?.moved ?? {};
  const parts = [[m.cameras, 'camera'], [m.clips, 'clip'], [m.bookmarks, 'bookmark'], [m.evidence, 'evidence pack']]
    .filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}${n === 1 ? '' : 's'}`);
  return `${label} is now with ${orgName}, in ${siteName}${parts.length ? `, with ${parts.join(', ')}` : ''}.`;
}

function selectField(label, id, name) {
  const select = el('select', { attrs: { id, name } });
  return { select, node: el('div', { className: 'field' }, [el('label', { text: label, attrs: { for: id } }), select]) };
}

const fill = (select, items) => {
  select.replaceChildren(...items.map((i) => el('option', { text: i.name, attrs: { value: i.id } })));
  select.value = items[0]?.id ?? '';
};

/**
 * Asks where to, then moves it. Null when cancelled; otherwise { result, org, site }.
 * @param {{ api: ReturnType<typeof import('./org-api.js').createOrgApi>, recorder: { id: string, name?: string },
 *   items: import('../../../src/repos/recorder-transfer-targets.js').TransferTarget[] }} input
 */
export async function transferDialog({ api, recorder, items }) {
  const label = recorder.name || recorder.id;
  const org = selectField('Organisation', uniqueId('transfer-org'), 'toOrgId');
  const site = selectField('Site', uniqueId('transfer-site'), 'toSiteId');
  fill(org.select, items.map((i) => i.org));
  const chosen = () => items.find((i) => i.org.id === org.select.value) ?? items[0];
  fill(site.select, chosen().sites);
  org.select.addEventListener('change', () => fill(site.select, chosen().sites));
  const tickId = uniqueId('transfer-sure');
  const tick = el('input', { attrs: { type: 'checkbox', id: tickId, name: 'sure' } });
  const sure = el('div', { className: 'field' }, [
    el('label', { className: 'check', attrs: { for: tickId } }, [tick, el('span', { text: `I understand our organisation loses ${label} and what hangs on it.` })]),
  ]);
  let where = null;
  const result = await formDialog({
    title: `Hand over ${label}`,
    intro: `${label} goes with its cameras, recordings saved here (clips, bookmarks, evidence packs) and settings backups. `
      + 'Our organisation keeps none of it: what is shared on it and its guest links stop working, and our views and tours lose it. '
      + 'Only the organisation that gets it can give it back.',
    fields: [org.node, site.node, sure],
    submitLabel: 'Hand over', busyText: 'Handing over…', danger: true,
    submit: async () => {
      const target = chosen();
      const place = target.sites.find((s) => s.id === site.select.value);
      if (!place) throw Object.assign(new Error('Choose the site it goes to.'), { details: { issues: [{ path: 'toSiteId', message: 'Choose a site.' }] } });
      if (!tick.checked) throw Object.assign(new Error('Tick the box to confirm.'), { details: { issues: [{ path: 'sure', message: 'Tick to confirm.' }] } });
      where = { org: target.org, site: place };
      try {
        return await api.transferRecorder(recorder.id, target.org.id, place.id);
      } catch (err) {
        throw new Error(transferErrorMessage(err, target.org.name), { cause: err });
      }
    },
  });
  return result ? { result, ...where } : null;
}
