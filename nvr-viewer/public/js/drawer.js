/**
 * The details drawer: slides over the right edge of the wall (it never takes wall space),
 * closes with its X button or Escape, and gives focus back to what opened it.
 * @param {{ root: HTMLElement, closeButton: HTMLElement, onClose: () => void }} parts
 * @returns {{ sync: (open: boolean) => void }}
 */
export function createDrawer({ root, closeButton, onClose }) {
  let isOpen = false;
  let returnTo = null;

  closeButton.addEventListener('click', () => onClose());
  root.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
  });

  return Object.freeze({
    /** Shows or hides the drawer to match the app state. @param {boolean} open */
    sync(open) {
      if (open === isOpen) return;
      isOpen = open;
      root.classList.toggle('open', open);
      root.inert = !open;
      root.setAttribute('aria-hidden', String(!open));
      if (open) {
        returnTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        closeButton.focus({ preventScroll: true });
      } else if (root.contains(document.activeElement) || document.activeElement === document.body) {
        if (returnTo?.isConnected) returnTo.focus({ preventScroll: true });
        returnTo = null;
      }
    },
  });
}
