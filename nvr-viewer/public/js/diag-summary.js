import { el } from './dom.js';
import { icon } from './icons.js';
import { summarize, recentProblems, whenText, LIGHTS, STATUS_LABEL } from './diag-plain.js';

const TONE_ICON = Object.freeze({ online: 'check-circle', warn: 'warning', offline: 'wifi-slash', unknown: 'info' });

/**
 * The everyday part of the drawer: how the recorders are doing, recent problems
 * in plain words, and what the status lights mean. No technical detail.
 * @returns {{ node: HTMLElement, setRecorders: (states: Array<{ name: string, status: string }>) => void,
 *   setProblems: (entries: Array<{ ts: number, level: string, message: string }>) => void,
 *   setError: (message: string) => void }}
 */
export function createSummary() {
  const statusIcon = el('span', { className: 'diag-status-icon' }, [icon('info', { size: 20 })]);
  const headline = el('p', { className: 'diag-headline', text: 'Checking your recorders…' });
  const detail = el('p', { className: 'diag-detail' });
  const status = el('div', { className: 'diag-status', attrs: { role: 'status', 'data-tone': 'unknown' } }, [
    statusIcon, el('div', {}, [headline, detail]),
  ]);
  const recorderList = el('ul', { className: 'diag-recorders', attrs: { 'aria-label': 'Recorders' } });
  const problemList = el('ul', { className: 'diag-problems' }, [
    el('li', { className: 'diag-problem none loading', text: 'Looking for recent problems…' }),
  ]);

  const node = el('section', { className: 'diag-section diag-summary', attrs: { 'aria-labelledby': 'diag-problems-title' } }, [
    status,
    recorderList,
    el('h3', { className: 'diag-subhead', text: 'Recent problems', attrs: { id: 'diag-problems-title' } }),
    problemList,
    lightsHelp(),
  ]);

  let lastRecorders = '';
  let lastProblems = '';

  function setRecorders(states) {
    const key = JSON.stringify(states.map((r) => [r.name, r.status]));
    if (key === lastRecorders) return;
    lastRecorders = key;
    const view = summarize(states);
    status.dataset.tone = view.tone;
    statusIcon.replaceChildren(icon(TONE_ICON[view.tone] ?? 'info', { size: 20 }));
    headline.textContent = view.headline;
    detail.textContent = view.detail;
    recorderList.hidden = states.length < 2 && view.tone === 'online';
    recorderList.replaceChildren(...states.map(recorderRow));
  }

  function setProblems(entries) {
    const problems = recentProblems(entries);
    const key = JSON.stringify(problems);
    if (key === lastProblems) return;
    lastProblems = key;
    if (!problems.length) {
      problemList.replaceChildren(el('li', { className: 'diag-problem none', text: 'No problems in the last 24 hours.' }));
      return;
    }
    problemList.replaceChildren(...problems.map(problemRow));
  }

  function setError(message) {
    lastRecorders = '';
    status.dataset.tone = 'offline';
    statusIcon.replaceChildren(icon('wifi-slash', { size: 20 }));
    headline.textContent = 'Status is not available right now';
    detail.textContent = `${message} Try again in a moment.`;
  }

  return { node, setRecorders, setProblems, setError };
}

/** @param {{ name: string, status: string }} r */
function recorderRow(r) {
  const view = STATUS_LABEL[r.status] ?? STATUS_LABEL.unknown;
  return el('li', { className: 'diag-recorder' }, [
    el('span', { className: 'diag-recorder-name', text: r.name, attrs: { title: r.name } }),
    el('span', { className: `state ${view.tone}`, text: view.label }),
  ]);
}

/** @param {{ text: string, ts: number, count: number, serious: boolean }} p */
function problemRow(p) {
  const when = p.count > 1 ? `${whenText(p.ts)} · ${p.count} times` : whenText(p.ts);
  return el('li', { className: `diag-problem ${p.serious ? 'serious' : ''}` }, [
    el('span', { className: 'diag-problem-text', text: p.text }),
    el('span', { className: 'diag-problem-time', text: when }),
  ]);
}

function lightsHelp() {
  return el('details', { className: 'diag-lights' }, [
    el('summary', { text: 'What the lights mean' }),
    el('ul', {}, LIGHTS.map((l) => el('li', {}, [
      el('span', { className: `state ${l.tone}`, text: l.label }),
      el('span', { text: l.text }),
    ]))),
  ]);
}
