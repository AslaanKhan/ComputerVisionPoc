/**
 * Creates an element. Text goes through textContent, never innerHTML.
 * @param {string} tag
 * @param {{ className?: string, text?: string, attrs?: Record<string, string>, on?: Record<string, EventListener> }} [opts]
 * @param {(Node|string|null|false)[]} [children]  falsy children are skipped
 * @returns {HTMLElement}
 */
export function el(tag, { className, text, attrs = {}, on = {} } = {}, children = []) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  Object.entries(attrs).forEach(([k, v]) => { if (v !== undefined && v !== null) node.setAttribute(k, v); });
  Object.entries(on).forEach(([event, handler]) => node.addEventListener(event, handler));
  children.forEach((child) => { if (child) node.append(child); });
  return node;
}

/**
 * A definition list of label/value rows; rows with an empty value are left out.
 * @param {Array<[string, string|Node|null|undefined]>} rows
 * @returns {HTMLElement}
 */
export function facts(rows) {
  return el('dl', { className: 'facts' }, rows
    .filter(([, value]) => value !== '' && value !== null && value !== undefined)
    .flatMap(([label, value]) => [
      el('dt', { text: label }),
      typeof value === 'string' ? el('dd', { text: value }) : el('dd', {}, [value]),
    ]));
}
