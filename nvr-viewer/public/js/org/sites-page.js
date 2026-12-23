/**
 * Sites (#/settings/sites, spec §12.2 and T6.1): the organisation's sites with their time zones and
 * the recorders in each. People who see recorders see this page; sites.manage adds, renames and
 * deletes sites (only an empty one), and recorders.manage moves a recorder to another site, which
 * changes who sees it (a share on the old site no longer reaches it). A plan with one site says so.
 * Hand over… gives a recorder to another organisation (transfer-dialog.js): an integrator's customer,
 * or any org for platform staff.
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { confirmDialog, toggleMenu } from '../ui-kit.js';
import { field, messageLine } from '../auth/form-kit.js';
import { uniqueId } from '../dialog-helpers.js';
import { browserTimeZone, timeZoneField } from '../time-zone-field.js';
import { formDialog } from './org-dialog.js';
import { canHandOver, movedWords, noTargetsWords, transferDialog } from './transfer-dialog.js';
import { recordersBySite, siteChanges, siteErrorMessage, siteLine } from './sites-model.js';

const ONE_SITE = 'Your plan has one site. More sites are not in your plan.';

/** The site form's fields, filled from `site` (or empty for a new one). */
function siteFields(site) {
  const name = field({ label: 'Name', name: 'site-name', autocomplete: 'off', attrs: { required: '', maxlength: '80' } });
  name.input.value = site?.name ?? '';
  const zone = timeZoneField(site?.timezone ?? browserTimeZone(), uniqueId('site-timezone'));
  const address = field({ label: 'Address (optional)', name: 'site-address', autocomplete: 'off', attrs: { maxlength: '300' } });
  address.input.value = site?.address ?? '';
  const values = () => ({ name: name.input.value.trim(), timezone: zone.input.value.trim(), address: address.input.value.trim() });
  return { nodes: [name.node, zone.node, address.node], values };
}

function moreButton(label, items) {
  if (!items.length) return null;
  const button = el('button', {
    className: 'icon-btn', attrs: { type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': label, title: 'More' },
  }, [icon('dots-three')]);
  button.addEventListener('click', () => toggleMenu(button, items, { label }));
  return button;
}

/**
 * @param {HTMLElement} root
 * @param {{ api: ReturnType<typeof import('./org-api.js').createOrgApi>, caps: object }} deps
 */
export function createSitesPage(root, { api, caps }) {
  const message = messageLine();
  let sites = [];
  let recorders = [];

  const orgId = () => caps.current()?.org?.id;
  const canManageSites = () => caps.can('sites.manage') && caps.feature('org.sites');
  const canShare = () => caps.can('grants.manage') && caps.feature('sharing.grants');
  const page = (children) => root.replaceChildren(el('div', { className: 'page org-page org-cards' }, children));

  async function load() {
    [sites, recorders] = await Promise.all([api.sites(orgId()), api.recorders()]);
  }

  async function enter() {
    page([el('p', { className: 'muted', text: 'Loading sites…' })]);
    try {
      await load();
      render();
    } catch (err) {
      page([el('p', { className: 'auth-message error', text: err.message })]);
    }
  }

  async function refresh(note) {
    try {
      await load();
      render();
      if (note) message.info(note);
    } catch (err) {
      message.error(err.message);
    }
  }

  function recorderRow(r, site) {
    const label = r.name || r.id;
    const canMove = sites.length > 1 && caps.can('recorders.manage', { nvrId: r.id });
    return el('li', { className: 'org-site-recorder' }, [
      icon('hard-drives', { size: 16 }),
      el('span', { className: 'org-site-recorder-name', text: label }),
      canMove ? el('button', {
        className: 'btn btn-sm btn-quiet', attrs: { type: 'button', 'aria-label': `Move ${label} to another site` }, on: { click: () => openMove(r, site) },
      }, [el('span', { text: 'Move…' })]) : null,
      // A recorder is shared by its id in the org (uuid); the list carries it when sign-in is on.
      canShare() && r.uuid && site.id ? el('button', {
        className: 'btn btn-sm btn-quiet', attrs: { type: 'button', 'aria-label': `Share ${label}` },
        on: { click: () => share({ type: 'recorder', id: r.uuid, nvrId: r.id, name: label, siteId: site.id, siteName: site.name }, site.timezone) },
      }, [el('span', { text: 'Share…' })]) : null,
      canHandOver(caps, r) ? el('button', {
        className: 'btn btn-sm btn-quiet', attrs: { type: 'button', 'aria-label': `Hand over ${label} to another organisation` }, on: { click: () => handOver(r) },
      }, [el('span', { text: 'Hand over…' })]) : null,
    ]);
  }

  function siteCard(site, inSite) {
    const items = [
      ...(site.id && canShare() ? [{ label: 'Share…', icon: 'share-network', onSelect: () => share({ type: 'site', id: site.id, name: site.name }, site.timezone) }] : []),
      ...(site.id && canManageSites() ? [
        { label: 'Edit…', icon: 'pencil-simple', onSelect: () => openSite(site) },
        { label: 'Delete…', icon: 'trash', danger: true, onSelect: () => remove(site, inSite.length) },
      ] : []),
    ];
    const titleId = uniqueId('org-site-title');
    return el('section', { className: 'home-block org-site org-card', attrs: { 'aria-labelledby': titleId } }, [
      el('div', { className: 'home-block-head' }, [
        el('div', { className: 'org-site-head' }, [
          el('h2', { text: site.name, attrs: { id: titleId } }),
          el('span', { className: 'muted', text: siteLine(site, site.recorderCount ?? inSite.length) }),
        ]),
        moreButton(`Options for ${site.name}`, items),
      ]),
      inSite.length ? el('ul', { className: 'org-site-recorders' }, inSite.map((r) => recorderRow(r, site))) : null,
    ]);
  }

  function render() {
    const bySite = recordersBySite(sites, recorders);
    const add = el('button', {
      className: 'btn btn-primary btn-sm', attrs: { type: 'button', 'data-perm': 'sites.manage', 'data-cap': 'org.sites' }, on: { click: () => openSite(null) },
    }, [icon('plus', { size: 14 }), el('span', { text: 'Add site' })]);
    const others = bySite.get('');
    page([
      el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'org-sites-title' } }, [
        el('div', { className: 'home-block-head' }, [
          el('h2', { attrs: { id: 'org-sites-title' } }, [el('span', { text: 'Sites ' }), el('span', { className: 'muted', text: String(sites.length) })]),
          add,
        ]),
        el('p', { className: 'muted', text: 'Each recorder belongs to one site. A site\'s time zone is used for its recordings and schedules.' }),
        caps.whyOff('org.sites') ? el('p', { className: 'org-hint', text: ONE_SITE }) : null,
        message.node,
      ]),
      ...sites.map((s) => siteCard(s, bySite.get(s.id))),
      others.length ? siteCard({ id: '', name: 'Other recorders', timezone: '' }, others) : null,
    ]);
  }

  async function share(resource, timezone) {
    message.clear();
    try {
      const { openShareDialog } = await import('../share/share-dialog.js');
      if (await openShareDialog({ api, caps, orgId: orgId(), resource, timezone })) message.info('Sharing saved.');
    } catch (err) {
      message.error(err.message);
    }
  }

  async function openSite(site) {
    const form = siteFields(site);
    const answer = await formDialog({
      title: site ? `Edit ${site.name}` : 'Add a site',
      intro: site ? null : 'A site is a place with recorders, like a shop or a building.',
      fields: form.nodes,
      submitLabel: site ? 'Save' : 'Add site', busyText: 'Saving…',
      submit: () => submitSite(site, form.values()),
    });
    if (answer) await refresh(site ? `${answer.name ?? site.name} is saved.` : `${answer.name} is added.`);
  }

  async function submitSite(site, values) {
    if (!values.name) throw new Error('Give the site a name.');
    if (!values.timezone) throw new Error('Pick the site\'s time zone.');
    try {
      if (!site) return await api.createSite(orgId(), { name: values.name, timezone: values.timezone, ...(values.address ? { address: values.address } : {}) });
      const changes = siteChanges(site, values);
      return Object.keys(changes).length ? await api.updateSite(orgId(), site.id, changes) : site;
    } catch (err) {
      throw new Error(siteErrorMessage(err), { cause: err });
    }
  }

  async function remove(site, count) {
    message.clear();
    if (count > 0 || site.recorderCount > 0) {
      message.error(siteErrorMessage({ code: 'SITE_NOT_EMPTY', details: { recorders: site.recorderCount ?? count } }));
      return;
    }
    const yes = await confirmDialog({ title: 'Delete site', text: `${site.name} will be deleted, with anything shared on it.`, confirmLabel: 'Delete', danger: true });
    if (!yes) return;
    try {
      await api.deleteSite(orgId(), site.id);
      await refresh(`${site.name} is deleted.`);
    } catch (err) {
      message.error(siteErrorMessage(err));
    }
  }

  async function openMove(recorder, from) {
    const label = recorder.name || recorder.id;
    const id = uniqueId('org-move-site');
    const targets = sites.filter((s) => s.id !== from.id);
    const select = el('select', { attrs: { id } }, targets.map((s) => el('option', { text: s.name, attrs: { value: s.id } })));
    select.value = targets[0]?.id ?? '';
    const answer = await formDialog({
      title: `Move ${label}`,
      intro: 'Who can see this recorder may change: anything shared on the site it leaves no longer reaches it, and what is shared on the new site does.',
      fields: [el('div', { className: 'field' }, [el('label', { text: 'Move to', attrs: { for: id } }), select])],
      submitLabel: 'Move', busyText: 'Moving…',
      submit: () => api.moveRecorder(recorder.id, select.value).catch((err) => { throw new Error(siteErrorMessage(err), { cause: err }); }),
    });
    if (answer) await refresh(`${label} is now in ${targets.find((s) => s.id === select.value)?.name ?? 'the other site'}.`);
  }

  async function handOver(recorder) {
    message.clear();
    const label = recorder.name || recorder.id;
    try {
      const answer = await api.transferTargets(recorder.id);
      if (!answer?.items?.length) {
        message.error(noTargetsWords(answer));
        return;
      }
      const done = await transferDialog({ api, recorder, items: answer.items });
      if (done) await refresh(movedWords(label, done.org.name, done.site.name, done.result));
    } catch (err) {
      message.error(err.message);
    }
  }

  return Object.freeze({ enter });
}
