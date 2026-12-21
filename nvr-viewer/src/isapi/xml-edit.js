// Small, safe edits to ISAPI XML documents: change one leaf element's text and keep the
// rest of the document exactly as the recorder sent it (Hikvision PUTs the whole document
// back, so unknown elements must survive). Only simple leaf elements are edited; values are
// always XML-escaped.

const XML_ESCAPES = Object.freeze({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' });

/** @param {unknown} value @returns {string} */
export const escapeXml = (value) => String(value).replace(/[&<>"']/g, (c) => XML_ESCAPES[c]);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * First element named `tag` (any namespace prefix) in `xml`, with the span of its content.
 * @returns {{ start: number, end: number, innerStart: number, innerEnd: number }|null}
 */
function findElement(xml, tag) {
  const re = new RegExp(`<((?:[\\w.-]+:)?${escapeRe(tag)})(\\s[^>]*?)?(/>|>)`, 'g');
  const open = re.exec(xml);
  if (!open) return null;
  const start = open.index;
  const innerStart = start + open[0].length;
  if (open[3] === '/>') return { start, end: innerStart, innerStart, innerEnd: innerStart, selfClosing: true };
  const close = new RegExp(`</${escapeRe(open[1])}\\s*>`, 'g');
  close.lastIndex = innerStart;
  const shut = close.exec(xml);
  if (!shut) return null;
  return { start, end: shut.index + shut[0].length, innerStart, innerEnd: shut.index, selfClosing: false };
}

/** The document's root element (skips the <?xml ?> declaration and comments). */
function rootOf(xml) {
  const m = /<([A-Za-z_][\w.:-]*)/g;
  let hit;
  while ((hit = m.exec(xml))) {
    const found = findElement(xml.slice(hit.index), hit[1]);
    if (found) return { ...found, offset: hit.index };
  }
  return null;
}

/**
 * Sets (or adds) one leaf element inside `inner`. A new element goes right after `after`
 * when that sibling exists, else at the end.
 */
function setIn(inner, tag, value, after) {
  const text = escapeXml(value);
  const hit = findElement(inner, tag);
  if (hit) {
    const element = `<${tag}>${text}</${tag}>`;
    if (hit.selfClosing) return inner.slice(0, hit.start) + element + inner.slice(hit.end);
    return inner.slice(0, hit.innerStart) + text + inner.slice(hit.innerEnd);
  }
  const anchor = after ? findElement(inner, after) : null;
  const at = anchor ? anchor.end : inner.length;
  return `${inner.slice(0, at)}<${tag}>${text}</${tag}>${inner.slice(at)}`;
}

/**
 * Applies `edit` to the content of the element at `path` (relative to the root element).
 * @param {string} xml @param {string[]} parents @param {(inner: string) => string} edit
 */
function editWithin(xml, parents, edit) {
  const root = rootOf(xml);
  if (!root) throw new Error('Not an XML document');
  let span = { innerStart: root.offset + root.innerStart, innerEnd: root.offset + root.innerEnd };
  for (const name of parents) {
    const inner = xml.slice(span.innerStart, span.innerEnd);
    const hit = findElement(inner, name);
    if (!hit || hit.selfClosing) throw new Error(`Element <${name}> not found`);
    span = { innerStart: span.innerStart + hit.innerStart, innerEnd: span.innerStart + hit.innerEnd };
  }
  return xml.slice(0, span.innerStart) + edit(xml.slice(span.innerStart, span.innerEnd)) + xml.slice(span.innerEnd);
}

/**
 * New document with the leaf at `path` set to `value` (added when missing). The original
 * string is untouched. The first matching child is used at each level.
 * @param {string|Buffer} xml @param {string[]} path e.g. ['sourceInputPortDescriptor', 'ipAddress']
 * @param {string|number} value @param {{ after?: string }} [opts] sibling to add a missing element after
 * @returns {string}
 */
export function setLeaf(xml, path, value, { after } = {}) {
  const doc = Buffer.isBuffer(xml) ? xml.toString('utf8') : String(xml);
  const tag = path[path.length - 1];
  return editWithin(doc, path.slice(0, -1), (inner) => setIn(inner, tag, value, after));
}

/**
 * New document without the leaf at `path` (unchanged when it is not there).
 * @param {string|Buffer} xml @param {string[]} path @returns {string}
 */
export function removeLeaf(xml, path) {
  const doc = Buffer.isBuffer(xml) ? xml.toString('utf8') : String(xml);
  const tag = path[path.length - 1];
  return editWithin(doc, path.slice(0, -1), (inner) => {
    const hit = findElement(inner, tag);
    return hit ? inner.slice(0, hit.start) + inner.slice(hit.end) : inner;
  });
}
