// A very small stand-in for the browser DOM, enough for UI helpers that build elements and listen to
// events (el(), icon(), attachPictureZoom). Selectors: ".class", "tag", "tag.class", comma lists.

class FakeClassList {
  constructor(node) { this.node = node; }
  get list() { return this.node.className.split(/\s+/).filter(Boolean); }
  contains(c) { return this.list.includes(c); }
  add(...cs) { this.node.className = [...new Set([...this.list, ...cs])].join(' '); }
  remove(...cs) { this.node.className = this.list.filter((c) => !cs.includes(c)).join(' '); }
  toggle(c, force) {
    const on = force === undefined ? !this.contains(c) : Boolean(force);
    if (on) this.add(c); else this.remove(c);
    return on;
  }
}

const matchesOne = (node, selector) => {
  const [tag, ...classes] = selector.trim().split('.');
  if (tag && node.tagName !== tag.toUpperCase()) return false;
  return classes.every((c) => node.classList.contains(c));
};

export class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.className = '';
    this.textContent = '';
    this.innerHTML = '';
    this.attributes = new Map();
    this.children = [];
    this.childNodes = [];
    this.strings = []; // plain text given to append(), beside the elements
    this.listeners = new Map();
    this.style = {};
    this.dataset = {};
    this.hidden = false;
    this.disabled = false;
    this.parent = null;
    this.classList = new FakeClassList(this);
    this.rect = { left: 0, top: 0, width: 400, height: 300 };
  }

  setAttribute(k, v) { this.attributes.set(k, String(v)); if (k === 'class') this.className = String(v); if (k === 'hidden') this.hidden = true; }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  removeAttribute(k) { this.attributes.delete(k); }
  addEventListener(type, fn) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]); }
  removeEventListener(type, fn) { this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn)); }
  dispatch(type, event = {}) { (this.listeners.get(type) ?? []).forEach((fn) => fn({ preventDefault() {}, stopPropagation() {}, target: this, ...event })); }
  append(...nodes) { nodes.forEach((n) => { if (typeof n === 'object' && n) { n.parent = this; this.children.push(n); } else if (typeof n === 'string') this.strings.push(n); }); }
  replaceChildren(...nodes) { this.children = []; this.strings = []; this.append(...nodes); }
  after(...nodes) {
    if (!this.parent) return;
    const at = this.parent.children.indexOf(this) + 1;
    nodes.forEach((n) => { n.parent = this.parent; });
    this.parent.children.splice(at, 0, ...nodes);
  }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; }
  get isConnected() { return true; }
  /** A select's options, each with its value attribute and text. */
  get options() {
    return this.children.filter((c) => c.tagName === 'OPTION').map((o) => ({ value: o.getAttribute('value') ?? '', textContent: o.textContent }));
  }
  getBoundingClientRect() { return { ...this.rect, right: this.rect.left + this.rect.width, bottom: this.rect.top + this.rect.height }; }
  setPointerCapture() {}
  closest() { return null; }
  click() { this.dispatch('click'); }
  focus() {}

  /** Every descendant, depth first. */
  descendants() { return this.children.flatMap((c) => [c, ...c.descendants()]); }
  querySelectorAll(selector) {
    const parts = selector.split(',');
    return this.descendants().filter((n) => parts.some((p) => matchesOne(n, p)));
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

/** Installs a fake `document` (and returns a function that removes it again). */
export function installFakeDom() {
  const before = globalThis.document;
  globalThis.document = {
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (ns, tag) => new FakeElement(tag),
  };
  return () => { globalThis.document = before; };
}
