/**
 * Home: the state of the whole site at a glance. Recorders with their cameras and storage, what
 * needs attention, saved views, every camera's state, and (on the local lab server) what the AI lab saw today.
 * Rebuilt only when what it shows changes, so focus and scroll stay put while polls arrive.
 */
import { el } from './dom.js';
import { icon } from './icons.js';
import { bytes } from './format.js';
import { layoutFigure } from './layout-menu.js';
import { cameraBoard, problemList, recorderRows, siteSummary } from './home-model.js';
import { renderLabToday } from './home-lab.js';

const NEAR_FULL = 0.98;

/**
 * @typedef {{ onLive: () => void, onAdd: () => void, onRecordings: () => void, onShowRecorder: (id: string) => void,
 *   onRecorderDetails: (id: string) => void, onCamera: (ref: { nvrId: string, cameraNo: number }) => void,
 *   onView: (id: string) => void, onLab: (sub?: string) => void }} HomeHandlers
 */

const button = (label, iconName, onClick, className = 'btn btn-sm', attrs = {}) => el('button', {
  className, attrs: { type: 'button', ...attrs }, on: { click: onClick },
}, [icon(iconName, { size: 14 }), label]);

function storageCell(row) {
  const s = row.storage;
  if (row.isCamera) return el('span', { className: 'muted', text: 'Camera only' });
  if (s.kind === 'unknown') return el('span', { className: 'muted', text: row.tone === 'online' && !s.failed ? 'Reading…' : '—' });
  if (s.kind === 'hidden') return el('span', { className: 'muted', text: 'Not shared', attrs: { title: 'This recorder user may not read disk status.' } });
  if (s.kind === 'none') return el('span', { className: 'state offline', text: 'No disk: not recording' });
  const ratio = s.usedBytes !== null ? s.usedBytes / s.capacityBytes : null;
  const text = s.usedBytes !== null ? `${bytes(s.usedBytes)} of ${bytes(s.capacityBytes)}` : `${bytes(s.capacityBytes)}`;
  return el('div', { className: 'home-storage' }, [
    el('div', { className: 'home-storage-line' }, [
      el('span', { className: 'mono', text }),
      s.healthy ? null : el('span', { className: 'state offline', text: 'Disk problem' }),
    ]),
    ratio === null ? null : el('div', {
      className: `meter ${ratio >= NEAR_FULL ? 'full' : ''}`,
      attrs: { role: 'img', 'aria-label': `${Math.round(ratio * 100)}% used` },
    }, [el('span', { attrs: { style: `width:${Math.round(ratio * 100)}%` } })]),
  ]);
}

/** The recorder's own state; cameras without video show in the Cameras column, not here. */
function statusCell(row) {
  const [word] = row.label.split(' · ');
  const tone = word === 'Online' ? 'online' : row.tone;
  return el('span', { className: `state ${tone}`, text: word, attrs: { title: row.title } });
}

function camerasCell(row) {
  if (row.total === null) return el('span', { className: 'muted', text: '—' });
  const tone = row.working === row.total ? '' : 'warn';
  return el('span', { className: `home-cams mono ${tone}`, text: `${row.working}/${row.total}` });
}

function recorderTable(rows, h) {
  if (!rows.length) {
    return el('div', { className: 'home-empty' }, [
      el('p', { text: 'Add the recorder your cameras are connected to, and its cameras appear here and on Live.' }),
      button('Add recorder', 'plus', h.onAdd, 'btn btn-primary btn-sm', { 'data-perm': 'recorders.manage' }),
    ]);
  }
  const head = el('thead', {}, [el('tr', {}, ['Recorder', 'Status', 'Cameras', 'Storage', ''].map((t) => el('th', { text: t, attrs: { scope: 'col' } })))]);
  const body = el('tbody', {}, rows.map((row) => el('tr', {}, [
    el('th', { attrs: { scope: 'row' } }, [
      el('button', {
        className: 'link-btn', text: row.name, attrs: { type: 'button', title: `Details of ${row.name}` },
        on: { click: () => h.onRecorderDetails(row.id) },
      }),
    ]),
    el('td', {}, [statusCell(row)]),
    el('td', {}, [camerasCell(row)]),
    el('td', {}, [storageCell(row)]),
    el('td', { className: 'home-row-action' }, [
      row.total ? el('button', {
        className: 'btn btn-quiet btn-sm', attrs: { type: 'button', 'aria-label': `Watch the cameras of ${row.name}` },
        on: { click: () => h.onShowRecorder(row.id) },
      }, [icon('squares-four', { size: 14 }), 'Watch']) : null,
    ]),
  ])));
  return el('div', { className: 'table-wrap' }, [el('table', { className: 'home-table' }, [head, body])]);
}

function problemsBlock(problems, h) {
  if (!problems.items.length) {
    return el('p', { className: 'home-ok' }, [icon('check-circle', { size: 16 }), 'Nothing needs attention']);
  }
  const items = problems.items.map((p) => el('li', {}, [
    el('button', {
      className: 'home-problem', attrs: { type: 'button' },
      on: { click: () => (p.kind === 'camera' ? h.onCamera({ nvrId: p.nvrId, cameraNo: p.cameraNo }) : h.onRecorderDetails(p.nvrId)) },
    }, [
      el('span', { className: `dot ${p.tone}` }),
      el('span', { className: 'home-problem-name', text: p.name }),
      el('span', { className: 'home-problem-text', text: p.kind === 'camera' ? `${p.text} · ${p.recorder}` : p.text }),
      icon('caret-right', { size: 12 }),
    ]),
  ]));
  return el('div', {}, [
    el('ul', { className: 'home-list' }, items),
    problems.more ? el('p', { className: 'muted home-more', text: `and ${problems.more} more` }) : null,
  ]);
}

function viewsBlock(views, h) {
  const all = { id: 'all', name: 'All cameras', shape: null };
  const list = views.status === 'ready' ? [all, ...views.views] : [all];
  return el('ul', { className: 'home-list' }, list.map((v) => el('li', {}, [
    el('button', { className: 'home-view', attrs: { type: 'button' }, on: { click: () => h.onView(v.id) } }, [
      v.shape ? layoutFigure(v.shape, { height: 14 }) : icon('squares-four', { size: 16 }),
      el('span', { className: 'home-view-name', text: v.name }),
      icon('caret-right', { size: 12 }),
    ]),
  ])));
}

const TONE_WORD = Object.freeze({ online: 'Sending video', warn: 'No video', checking: 'Not known' });

function boardTile(nvrId, camera, h) {
  const word = TONE_WORD[camera.tone];
  return el('li', {}, [
    el('button', {
      className: `home-tile ${camera.tone}`,
      attrs: { type: 'button', title: `${camera.name}: ${word.toLowerCase()}. Open on Live`, 'aria-label': `${camera.name}, ${word.toLowerCase()}. Open on Live` },
      on: { click: () => h.onCamera({ nvrId, cameraNo: camera.cameraNo }) },
    }, [
      el('span', { className: `dot ${camera.tone}` }),
      el('span', { className: 'home-tile-name', text: camera.name }),
      camera.tone === 'warn' ? el('span', { className: 'home-tile-note', text: 'No video' }) : null,
    ]),
  ]);
}

/** Every camera by recorder, names and states only: no video, so the recorders are asked nothing. */
function boardBlock(groups, h) {
  return groups.map((g) => el('div', { className: 'home-board-group' }, [
    groups.length > 1 || g.down ? el('h3', { className: 'home-subhead' }, [
      g.name,
      g.down ? el('span', { className: 'state offline', text: 'Not responding' }) : null,
    ]) : null,
    el('ul', { className: 'home-board', attrs: { 'aria-label': `Cameras of ${g.name}` } }, g.cameras.map((c) => boardTile(g.id, c, h))),
  ]));
}

const block = (title, id, children, extra = null) => el('section', { className: 'home-block', attrs: { 'aria-labelledby': id } }, [
  el('div', { className: 'home-block-head' }, [el('h2', { text: title, attrs: { id } }), extra]),
  ...children,
]);

/**
 * @param {HTMLElement} root
 * @param {HomeHandlers} handlers
 */
export function createHome(root, handlers) {
  let signature = '';
  const labSlot = el('div', { className: 'home-lab-slot' });
  let lab = null;

  function render(s) {
    const summary = siteSummary(s);
    const rows = recorderRows(s);
    const problems = problemList(s);
    const board = cameraBoard(s);
    // Tooltips (how fast a recorder answered) change with every check: not worth a rebuild.
    const sig = JSON.stringify([summary, rows.map(({ title, ...rest }) => rest), problems, board, s.views, Boolean(lab)]);
    if (sig === signature) return;
    signature = sig;
    root.replaceChildren(el('div', { className: 'page home' }, [
      el('div', { className: 'home-status' }, [
        el('p', { className: `home-status-line state ${summary.tone}`, text: summary.text, attrs: { role: 'status' } }),
        el('div', { className: 'home-status-actions' }, [
          button('Watch live', 'video-camera', handlers.onLive, 'btn btn-primary btn-sm'),
          button('Find a recording', 'film-strip', handlers.onRecordings),
        ]),
      ]),
      el('div', { className: 'home-grid' }, [
        el('div', { className: 'home-recorders' }, [
          block('Recorders', 'home-recorders-title', [recorderTable(rows, handlers)],
            button('Add', 'plus', handlers.onAdd, 'btn btn-quiet btn-sm', { 'data-perm': 'recorders.manage' })),
        ]),
        el('div', { className: 'home-problems' }, [
          block('Needs attention', 'home-problems-title', [problemsBlock(problems, handlers)]),
        ]),
        el('div', { className: 'home-side' }, [
          block('Saved views', 'home-views-title', [viewsBlock(s.views, handlers)]),
          lab ? labSlot : null,
        ]),
        board.length ? el('div', { className: 'home-cameras' }, [
          block('Cameras', 'home-cameras-title', boardBlock(board, handlers),
            button('Watch all', 'squares-four', () => handlers.onView('all'), 'btn btn-quiet btn-sm')),
        ]) : null,
      ]),
    ]));
  }

  return Object.freeze({
    render,
    /** Shows or updates the AI lab's block (local lab server only). @param {object|null} data */
    setLab(data) {
      const had = Boolean(lab);
      lab = data;
      if (data) renderLabToday(labSlot, data, handlers.onLab); // updated in place
      if (had !== Boolean(data)) signature = ''; // the block appears or leaves: rebuild on the next render
    },
  });
}
