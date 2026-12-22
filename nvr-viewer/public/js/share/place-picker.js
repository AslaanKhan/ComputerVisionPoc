/**
 * "Where": the place a share is on (spec §3.8, §13), for a dialog that starts from who rather than
 * from what (the Groups page). The whole organisation, a site, a recorder, or one camera of a
 * recorder. Recorders and cameras are named by the ids grants use (`uuid`, §12.9 "Needs server").
 */
import { el } from '../dom.js';
import { uniqueId } from '../dialog-helpers.js';

/** [value, label, group?] rows for the place select. Pure, for tests. */
export function placeChoices(sites, recorders) {
  const rows = [['', 'Choose…'], ['org:', 'The whole organisation']];
  if (sites.length) rows.push([sites.map((s) => [`site:${s.id}`, s.name]), null, 'Sites']);
  const named = recorders.filter((r) => r.uuid);
  if (named.length) rows.push([named.map((r) => [`recorder:${r.uuid}`, r.name]), null, 'Recorders']);
  return rows;
}

function selectOf(label, rows, describedBy) {
  const id = uniqueId('place-sel');
  const input = el('select', { attrs: { id, ...(describedBy ? { 'aria-describedby': describedBy } : {}) } }, rows.map(([v, text, group]) => (group
    ? el('optgroup', { attrs: { label: group } }, v.map(([gv, gt]) => el('option', { text: gt, attrs: { value: gv } })))
    : el('option', { text, attrs: { value: String(v) } }))));
  return { input, node: el('div', { className: 'field' }, [el('label', { text: label, attrs: { for: id } }), input]) };
}

/**
 * @param {{ orgId: string, sites: object[], recorders: object[], cameras: (nvrId: string) => Promise<object[]> }} opts
 *   recorders as GET /api/nvrs gives them ({id, uuid, name}); cameras(nvrId) → [{cameraNo, name, uuid}]
 * @returns {{ nodes: Node[], read: () => ({ error: string } | { resource: { type: string, id: string } }) }}
 */
export function placePicker({ orgId, sites, recorders, cameras }) {
  const place = selectOf('Where', placeChoices(sites, recorders));
  const camera = selectOf('Which cameras', [['', 'Every camera of the recorder']]);
  camera.node.hidden = true;
  let asked = 0;

  async function loadCameras(recorder) {
    const turn = ++asked;
    camera.input.replaceChildren(el('option', { text: 'Every camera of the recorder', attrs: { value: '' } }));
    camera.input.value = '';
    camera.node.hidden = !recorder;
    if (!recorder) return;
    const list = (await cameras(recorder.id).catch(() => [])).filter((c) => c.uuid);
    if (turn !== asked) return; // another recorder was picked meanwhile
    camera.input.append(...list.map((c) => el('option', { text: `Camera ${c.cameraNo}${c.name ? `: ${c.name}` : ''}`, attrs: { value: c.uuid } })));
  }

  const picked = () => String(place.input.value ?? '').split(/:(.*)/s);
  place.input.addEventListener('change', () => {
    const [type, id] = picked();
    loadCameras(type === 'recorder' ? recorders.find((r) => r.uuid === id) : null);
  });

  const read = () => {
    const [type, id] = picked();
    if (!type) return { error: 'Choose where they get access.' };
    if (type === 'org') return { resource: { type: 'org', id: orgId } };
    const cameraId = String(camera.input.value ?? '');
    if (type === 'recorder' && cameraId) return { resource: { type: 'camera', id: cameraId } };
    return { resource: { type, id } };
  };
  return { nodes: [place.node, camera.node], read };
}
