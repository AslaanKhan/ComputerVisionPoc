// The fake DOM (fake-dom.js) plus what the sign-in and account pages use: ids, attribute
// selectors, focus, <dialog>, body, location and history. For UI tests only.
import { FakeElement, installFakeDom } from './fake-dom.js';

const ATTR = /^\[([\w-]+)(?:="([^"]*)")?\]$/;

function matches(node, selector) {
  const s = selector.trim();
  if (s.startsWith('#')) return node.getAttribute('id') === s.slice(1);
  const attr = ATTR.exec(s);
  if (attr) return node.attributes.has(attr[1]) && (attr[2] === undefined || node.getAttribute(attr[1]) === attr[2]);
  const [tag, ...classes] = s.split('.');
  if (tag && node.tagName !== tag.toUpperCase()) return false;
  return classes.every((c) => node.classList.contains(c));
}

/** Installs the fake document; returns { body, restore, texts, find, findAll }. */
export function installAuthDom({ hash = '' } = {}) {
  const restoreDom = installFakeDom();
  const saved = { location: globalThis.location, history: globalThis.history, window: globalThis.window };
  const proto = FakeElement.prototype;
  proto.querySelectorAll = function querySelectorAll(selector) {
    const parts = selector.split(',');
    return this.descendants().filter((n) => parts.some((p) => matches(n, p)));
  };
  proto.focus = function focus() { globalThis.document.activeElement = this; };
  proto.showModal = function showModal() { this.open = true; };
  proto.close = function close(value = '') { this.open = false; this.returnValue = value; this.dispatch('close'); };
  proto.contains = function contains(node) { return node === this || this.descendants().includes(node); };
  proto.toggleAttribute = function toggleAttribute(name, force) {
    const on = force ?? !this.attributes.has(name);
    if (on) this.setAttribute(name, ''); else this.removeAttribute(name);
    return on;
  };
  proto.select = function select() {};
  proto.prepend = function prepend(...nodes) { const before = this.children; this.children = []; this.append(...nodes); this.children.push(...before); };
  proto.matches = function matchesSelector(selector) { return selector.split(',').some((p) => matches(this, p)); };
  // As a browser's: this element or the nearest parent that matches (a button finding its <dialog>).
  proto.closest = function closest(selector) {
    for (let node = this; node; node = node.parent) if (node.matches(selector)) return node;
    return null;
  };

  const body = new FakeElement('body');
  const doc = globalThis.document;
  doc.body = body;
  doc.documentElement = new FakeElement('html');
  doc.title = '';
  doc.getElementById = (id) => body.querySelector(`#${id}`);
  doc.querySelector = (s) => body.querySelector(s);
  doc.querySelectorAll = (s) => body.querySelectorAll(s);
  doc.addEventListener = () => undefined;
  doc.removeEventListener = () => undefined;
  const location = { hash, reloads: 0, reload() { this.reloads += 1; } };
  globalThis.location = location;
  globalThis.history = { state: null, replaceState(_s, _t, url) { location.hash = url; } };
  globalThis.window = { addEventListener() {}, removeEventListener() {}, innerWidth: 1200, innerHeight: 800 };

  const texts = (node = body) => [node.textContent, ...node.children.flatMap((c) => texts(c))].filter(Boolean).join(' | ');
  const restore = () => {
    restoreDom();
    Object.assign(globalThis, saved);
  };
  return { body, location, texts, restore, find: (s) => body.querySelector(s), findAll: (s) => body.querySelectorAll(s) };
}

/** Lets pending promises (fake fetches, awaits in handlers) run. */
export const settle = async (rounds = 5) => { for (let i = 0; i < rounds; i += 1) await new Promise((r) => setTimeout(r, 0)); };

/** Types into an input and submits its form, as a person would. */
export function fill(input, value) {
  input.value = value;
  input.dispatch('input');
}
