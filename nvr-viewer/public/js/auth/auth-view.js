/**
 * The full-page view the sign-in pages draw into (spec §13): no nav, the app's own look, one card
 * in the middle. While it is up, body[data-auth="page"] hides the app's shell (auth.css).
 */
import { el } from '../dom.js';
import { icon } from '../icons.js';

const APP_NAME = 'NVR Viewer';

/**
 * @returns {{ show: (page: { title: string, intro?: string, body: (Node|null)[], focus?: HTMLElement }) => void,
 *   addBelow: (node: Node) => void, remove: () => void }}
 */
export function mountAuthView(doc = document) {
  doc.getElementById('auth-view')?.remove();
  const heading = el('h1', { className: 'auth-title', attrs: { id: 'auth-title', tabindex: '-1' } });
  const intro = el('p', { className: 'auth-intro', attrs: { id: 'auth-intro' } });
  const content = el('div', { className: 'auth-content' });
  const card = el('section', { className: 'auth-card', attrs: { 'aria-labelledby': 'auth-title' } }, [
    el('div', { className: 'auth-brand' }, [
      el('span', { className: 'auth-brand-mark', attrs: { 'aria-hidden': 'true' } }, [icon('video-camera', { size: 18 })]),
      el('span', { text: APP_NAME }),
    ]),
    heading, intro, content,
  ]);
  const view = el('main', { className: 'auth-view', attrs: { id: 'auth-view' } }, [card]);
  doc.body.dataset.auth = 'page';
  doc.body.append(view);

  return Object.freeze({
    /** focus: the field to start in; otherwise the title, so a new step is read from the top. */
    show({ title, intro: introText = '', body, focus }) {
      heading.textContent = title;
      intro.textContent = introText;
      intro.hidden = !introText;
      content.replaceChildren(...body.filter(Boolean));
      doc.title = `${title} · ${APP_NAME}`;
      (focus ?? heading).focus({ preventScroll: true });
    },
    /** Under what every page shows. @param {Node} node */
    addBelow(node) { card.append(node); },
    remove() {
      view.remove();
      delete doc.body.dataset.auth;
    },
  });
}
