// Shared state for same-page drag-and-drop of cameras onto wall tiles. Custom dataTransfer
// values are not readable during dragover in every browser, so the payload is kept here and
// dataTransfer is set only so the browser shows a drag. Mouse/pointer only; click-to-place
// still works everywhere (including touch).

/** @typedef {{ type: 'camera', nvrId: string, cameraNo: number } | { type: 'slot', slot: number }} DragPayload */

let payload = null;

/** @param {DragPayload} next */
export function startDrag(next) {
  payload = next;
  document.body.classList.add('dragging');
}

/** @returns {DragPayload|null} */
export const currentDrag = () => payload;

export function endDrag() {
  payload = null;
  document.body.classList.remove('dragging');
  document.querySelectorAll('.drag-over').forEach((n) => n.classList.remove('drag-over'));
}
