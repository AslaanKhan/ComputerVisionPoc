/**
 * The audit log (#/settings/audit, spec §13): filter by time, person, action and resource; each row
 * opens to its details; rows done by platform staff are marked "Platform support"; "Show more"
 * follows the server's cursor; a CSV download (at most 31 days) where the plan has it.
 * The platform console's log (platform/audit-page.js) is this page with another `source`: the
 * platform route, an Organisation column, a page size, and no download.
 */
import { el, facts } from '../dom.js';
import { icon } from '../icons.js';
import { uniqueId } from '../dialog-helpers.js';
import { messageLine } from '../auth/form-kit.js';
import {
  actorText, auditQuery, auditTime, detailRows, exportRange, isSupportActor, resourceText,
} from './audit-model.js';

const FILTERS = Object.freeze([
  ['from', 'From', 'date'], ['to', 'To', 'date'], ['actor', 'Person', 'search'], ['action', 'Action', 'search'], ['resource', 'Resource', 'search'],
]);

function filterField([key, label, type]) {
  const id = uniqueId(`audit-${key}`);
  const input = el('input', { attrs: { id, name: key, type, autocomplete: 'off', spellcheck: 'false', ...(type === 'search' ? { maxlength: '100' } : {}) } });
  return { key, input, node: el('div', { className: 'field' }, [el('label', { text: label, attrs: { for: id } }), input]) };
}

/** Starts a download of a same-origin address. @param {string} url */
function download(url) {
  const a = el('a', { attrs: { href: url, download: '' } });
  document.body.append(a);
  a.click();
  a.remove();
}

/**
 * @typedef {{ title: string, read: (q: Record<string, string>) => Promise<{ items?: object[], nextCursor?: string|null }>,
 *   exportUrl: ((range: { from: string, to: string }) => string)|null, orgName?: ((orgId: string|null) => string)|null,
 *   pageSizes?: number[]|null }} AuditSource
 *   orgName: adds the Organisation column; pageSizes: a "Per page" choice sent as `limit`
 */

/** The org's own log (the default source). */
const orgSource = (api, caps) => {
  const orgId = () => caps.current()?.org?.id;
  return { title: 'Audit log', read: (q) => api.audit(orgId(), q), exportUrl: (range) => api.auditExportUrl(orgId(), range), orgName: null, pageSizes: null };
};

function pageSizeField(sizes) {
  if (!sizes?.length) return null;
  const id = uniqueId('audit-limit');
  const input = el('select', { attrs: { id, name: 'limit' } }, sizes.map((n) => el('option', { text: String(n), attrs: { value: String(n) } })));
  input.value = String(sizes[0]);
  return { key: 'limit', input, node: el('div', { className: 'field' }, [el('label', { text: 'Per page', attrs: { for: id } }), input]) };
}

/**
 * @param {HTMLElement} root
 * @param {{ api?: ReturnType<typeof import('./org-api.js').createOrgApi>, caps?: object, source?: AuditSource }} deps
 */
export function createAuditPage(root, { api, caps, source }) {
  const src = source ?? orgSource(api, caps);
  const columns = src.orgName ? 6 : 5;
  const message = messageLine();
  const fields = FILTERS.map(filterField);
  const perPage = pageSizeField(src.pageSizes);
  const values = () => Object.fromEntries(fields.map((f) => [f.key, f.input.value]));
  const body = el('tbody');
  const count = el('p', { className: 'muted org-audit-count', attrs: { role: 'status', 'aria-live': 'polite' } });
  const more = el('button', { className: 'btn btn-sm', text: 'Show more', attrs: { type: 'button', hidden: '' }, on: { click: () => load(true) } });
  let cursor = null;
  let shown = 0;
  let busy = false;

  function row(item) {
    const detailsId = uniqueId('audit-row');
    const toggle = el('button', {
      className: 'icon-btn org-audit-toggle',
      attrs: { type: 'button', 'aria-expanded': 'false', 'aria-controls': detailsId, 'aria-label': `Details of ${item.action} at ${auditTime(item.at)}` },
    }, [icon('caret-right', { size: 14 })]);
    const who = el('div', { className: 'org-who' }, [
      el('span', { text: actorText(item.actor) }),
      isSupportActor(item.actor) ? el('span', { className: 'org-chip org-chip-support', text: 'Platform support' }) : null,
    ]);
    const main = el('tr', { className: item.outcome === 'failure' ? 'org-audit-failed' : '' }, [
      el('td', { className: 'org-cell-actions' }, [toggle]),
      el('td', { className: 'mono org-audit-time', text: auditTime(item.at), attrs: { 'data-label': 'When' } }),
      el('td', { className: 'org-cell-who', attrs: { 'data-label': 'Who' } }, [who]),
      el('td', { attrs: { 'data-label': 'Action' } }, [
        el('code', { className: 'org-audit-action', text: item.action ?? '' }),
        item.outcome === 'failure' ? el('span', { className: 'org-chip', text: 'Failed' }) : null,
      ]),
      src.orgName ? el('td', { attrs: { 'data-label': 'Organisation' }, text: src.orgName(item.orgId ?? null) }) : null,
      el('td', { attrs: { 'data-label': 'Resource' }, text: resourceText(item.resource) }),
    ]);
    const details = el('tr', { className: 'org-audit-details', attrs: { id: detailsId, hidden: '' } }, [
      el('td', { attrs: { colspan: String(columns) } }, [facts(detailRows(item))]),
    ]);
    toggle.addEventListener('click', () => {
      const open = toggle.getAttribute('aria-expanded') !== 'true';
      toggle.setAttribute('aria-expanded', String(open));
      details.hidden = !open;
    });
    return [main, details];
  }

  async function load(append = false) {
    if (busy) return;
    busy = true;
    message.clear();
    more.disabled = true;
    try {
      const limit = perPage ? { limit: perPage.input.value } : {};
      const answer = await src.read({ ...auditQuery(values()), ...limit, ...(append && cursor ? { cursor } : {}) });
      const items = answer?.items ?? [];
      if (!append) { body.replaceChildren(); shown = 0; }
      items.forEach((item) => body.append(...row(item)));
      shown += items.length;
      cursor = answer?.nextCursor ?? null;
      more.hidden = !cursor;
      count.textContent = shown ? `Showing ${shown} ${shown === 1 ? 'entry' : 'entries'}${cursor ? '; there are more' : ''}.` : 'Nothing matches these filters.';
    } catch (err) {
      message.error(err.message);
    } finally {
      busy = false;
      more.disabled = false;
    }
  }

  function exportCsv() {
    const range = exportRange(values());
    if ('error' in range) { message.error(range.error); return; }
    message.clear();
    download(src.exportUrl(range));
  }

  function render() {
    const form = el('form', { className: 'org-audit-filters', attrs: { 'aria-label': 'Filter the audit log', novalidate: '' } }, [
      ...fields.map((f) => f.node),
      perPage?.node ?? null,
      el('div', { className: 'org-audit-buttons' }, [
        el('button', { className: 'btn btn-primary btn-sm', text: 'Show', attrs: { type: 'submit' } }),
        el('button', { className: 'btn btn-quiet btn-sm', text: 'Clear', attrs: { type: 'button' }, on: { click: () => { fields.forEach((f) => { f.input.value = ''; }); load(); } } }),
      ]),
    ]);
    form.addEventListener('submit', (e) => { e.preventDefault(); load(); });
    const csv = !src.exportUrl ? null : el('button', {
      className: 'btn btn-sm', attrs: { type: 'button', 'data-cap': 'audit.export', title: 'Download the From–To days as CSV (at most 31 days)' }, on: { click: exportCsv },
    }, [icon('download-simple', { size: 14 }), el('span', { text: 'Download CSV' })]);
    const head = ['When', 'Who', 'Action', ...(src.orgName ? ['Organisation'] : []), 'Resource'].map((t) => el('th', { text: t, attrs: { scope: 'col' } }));
    root.replaceChildren(el('div', { className: 'page org-page' }, [el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'org-audit-title' } }, [
      el('div', { className: 'home-block-head' }, [el('h2', { text: src.title, attrs: { id: 'org-audit-title' } }), csv]),
      form,
      message.node,
      count,
      el('div', { className: 'org-table-wrap' }, [el('table', { className: 'org-table org-audit' }, [
        el('thead', {}, [el('tr', {}, [el('th', { attrs: { scope: 'col' } }, [el('span', { className: 'visually-hidden', text: 'Open' })]), ...head])]),
        body,
      ])]),
      more,
    ])]));
  }

  let rendered = false;
  return Object.freeze({
    enter: () => {
      if (!rendered) { render(); rendered = true; }
      return load();
    },
  });
}
