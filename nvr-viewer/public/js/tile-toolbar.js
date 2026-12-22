import { el } from './dom.js';
import { icon } from './icons.js';
import { openMenu, toggleMenu } from './ui-kit.js';

/**
 * The button row at the bottom of a camera tile. It is never wider than the tile: it shows as many
 * buttons as fit, most useful first, and puts the rest in a "More" (⋯) menu. On a tiny tile only
 * "More" shows. Widths are measured (labels, fonts and which buttons a camera has all vary), again
 * whenever the tile changes size or a button changes.
 *
 * Each button carries data-priority (lower shows first) and, for the menu, data-icon and data-name.
 * A button that needs attention (data-urgent="1", e.g. a clip being recorded) shows first of all.
 * Hidden buttons (a camera without a motor has no Move; a page's CSS may leave some out) take no part.
 */

/** Space between buttons when the CSS gives none (.tile-bottom gap is read from the row). */
const DEFAULT_GAP = 8;
/** Below this width a tile shows only "More": a few icons would cover most of its picture. */
export const MIN_WIDTH_FOR_BUTTONS = 150;
const OVERFLOW = 'data-overflow';

/**
 * Which buttons to show. Pure, for tests.
 * @param {{ priority: number, width: number }[]} items  in the order they sit in the row
 * @param {number} available  the row's inner width, px
 * @param {{ moreWidth: number, gap?: number, minWidth?: number }} opts  minWidth: with less room than this,
 *   only "More" shows
 * @returns {{ shown: boolean[], more: boolean }}  shown[i] for items[i]; more: whether "More" shows
 */
export function planToolbar(items, available, { moreWidth, gap = DEFAULT_GAP, minWidth = MIN_WIDTH_FOR_BUTTONS }) {
  const rowWidth = (widths) => widths.reduce((sum, w) => sum + w, 0) + Math.max(0, widths.length - 1) * gap;
  if (items.length && available >= minWidth && rowWidth(items.map((i) => i.width)) <= available) {
    return { shown: items.map(() => true), more: false };
  }
  const shown = items.map(() => false);
  if (!items.length) return { shown, more: false };
  if (available < minWidth) return { shown, more: true };
  let used = moreWidth;
  const order = items.map((item, index) => ({ ...item, index })).sort((a, b) => a.priority - b.priority || a.index - b.index);
  for (const item of order) {
    if (used + gap + item.width > available) break; // strictly by priority, so the row is predictable
    used += gap + item.width;
    shown[item.index] = true;
  }
  return { shown, more: true };
}

const isUrgent = (button) => button.dataset.urgent === '1';
const priorityOf = (button) => (isUrgent(button) ? -1 : Number(button.dataset.priority ?? 50));

/** The short name of a button in the "More" menu. */
function menuLabel(button) {
  const text = button.querySelector('span')?.textContent?.trim() ?? '';
  if (button.classList.contains('clip-recording') && text) return `Stop recording (${text})`;
  return button.dataset.name || text || button.getAttribute('aria-label') || button.title;
}

/**
 * The button to open a menu under: the button itself, or "More" while the button is in that menu.
 * @param {HTMLElement} button @returns {HTMLElement}
 */
export function visibleAnchor(button) {
  if (!button.hasAttribute(OVERFLOW)) return button;
  return button.closest('.tile-bottom')?.querySelector('.tile-more') ?? button;
}

/**
 * Builds the row and keeps it fitting its tile.
 * @param {(HTMLElement|null)[]} buttons  in the order they show; null is skipped
 * @param {{ label?: string }} [opts]  label: what the row is for (e.g. "Front door buttons")
 * @returns {HTMLElement}
 */
export function tileToolbar(buttons, { label = 'Camera buttons' } = {}) {
  const actions = buttons.filter(Boolean);
  const more = el('button', {
    className: 'tile-action tile-more',
    attrs: { type: 'button', title: 'More actions', 'aria-label': 'More actions', 'aria-haspopup': 'menu', 'aria-expanded': 'false', [OVERFLOW]: '' },
    on: {
      click: (e) => { e.stopPropagation(); toggleMenu(more, menuItems(), { label: 'More actions' }); },
      dblclick: (e) => e.stopPropagation(),
      keydown: (e) => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        e.preventDefault();
        e.stopPropagation();
        openMenu(more, menuItems(), { label: 'More actions' });
      },
    },
  }, [icon('dots-three', { size: 16 })]);
  const bar = el('div', { className: 'tile-bottom', attrs: { role: 'toolbar', 'aria-label': label } }, [...actions, more]);

  function menuItems() {
    return actions.filter((b) => b.hasAttribute(OVERFLOW) && !b.hidden && !b.hasAttribute('data-denied')).map((b) => ({
      label: menuLabel(b),
      icon: b.dataset.icon,
      disabled: b.disabled,
      danger: isUrgent(b) && b.classList.contains('clip-recording'),
      onSelect: () => b.click(),
    }));
  }

  // Only attributes the observer below ignores change here (data-overflow, the row's class), so
  // fitting never sets itself off again.
  let queued = false;
  function fit() {
    queued = false;
    if (!bar.isConnected || bar.clientWidth === 0) return; // not laid out (hidden while a replay plays)
    const available = bar.clientWidth - padding(bar);
    actions.forEach((b) => b.removeAttribute(OVERFLOW));
    more.removeAttribute(OVERFLOW);
    bar.classList.remove('compact');
    // Hidden buttons (no motor, or left out by a page's CSS, like Move in a pop-out window) have no width.
    const present = actions.filter((b) => !b.hidden && !b.hasAttribute('data-denied') && b.offsetWidth > 0);
    const gap = parseFloat(getComputedStyle(bar).columnGap) || DEFAULT_GAP;
    const moreWidth = more.offsetWidth;
    more.setAttribute(OVERFLOW, '');
    // The tile's own width decides "only More" (a zoomed picture's badge narrows the row, not the tile).
    const opts = { moreWidth, gap, minWidth: bar.clientWidth < MIN_WIDTH_FOR_BUTTONS ? Infinity : 0 };
    const widths = () => present.map((b) => ({ priority: priorityOf(b), width: b.offsetWidth }));
    let plan = planToolbar(widths(), available, opts);
    if (plan.more) {
      // Icons only, before anything goes into "More".
      bar.classList.add('compact');
      plan = planToolbar(widths(), available, opts);
    }
    present.forEach((b, i) => { if (!plan.shown[i]) b.setAttribute(OVERFLOW, ''); });
    if (plan.more) more.removeAttribute(OVERFLOW);
    // A focused button that just went into the menu hands its focus to "More".
    if (present.some((b) => b.hasAttribute(OVERFLOW) && b === document.activeElement)) more.focus({ preventScroll: true });
  }
  const queue = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(fit);
  };

  if (typeof ResizeObserver === 'function') new ResizeObserver(queue).observe(bar);
  // A button changing (a clip's running time, Move hidden for a camera without a motor) changes the row.
  if (typeof MutationObserver === 'function') {
    new MutationObserver(queue).observe(bar, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'data-urgent', 'data-denied'] });
  }
  return bar;
}

/** Left and right padding of the row, px. */
function padding(node) {
  const style = getComputedStyle(node);
  return (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
}
