// Which object detector the lab uses, and at what size it looks at the whole picture. Chosen in the lab
// panel, kept in this browser (localStorage), shared by every lab on the page (one detection worker).
// RF-DETR Nano at 640 is the default: on our own cameras it found 75 % of people where D-FINE S at 640 found
// 60 % (investigation/model-eval.md). 960 finds more small, far-away people for about twice the work.

export const STORAGE_KEY = 'nvr-lab-detector';

/** The choices offered, best default first. `sizes`: whole-picture sizes there is a model for. */
export const CHOICES = Object.freeze([
  Object.freeze({ model: 'rfdetr', size: 640, label: 'RF-DETR Nano · 640 (default)' }),
  Object.freeze({ model: 'rfdetr', size: 960, label: 'RF-DETR Nano · 960 (more accurate, about 2× the work)' }),
  Object.freeze({ model: 'dfine', size: 640, label: 'D-FINE S · 640 (366 kinds, fallback)' }),
  Object.freeze({ model: 'dfine', size: 320, label: 'D-FINE S · 320 (fastest, misses most people)' }),
]);

export const DEFAULT_CHOICE = Object.freeze({ model: CHOICES[0].model, size: CHOICES[0].size });

/** A valid { model, size } from anything (a stored choice may be old or hand-edited). */
export function normalChoice(choice) {
  const found = CHOICES.find((c) => c.model === choice?.model && c.size === choice?.size)
    ?? CHOICES.find((c) => c.model === choice?.model);
  return Object.freeze(found ? { model: found.model, size: found.size } : { ...DEFAULT_CHOICE });
}

export const choiceKey = (c) => `${c.model}@${c.size}`;

/** The stored choice, or the default. */
export function loadChoice(storage = globalThis.localStorage) {
  try {
    return normalChoice(JSON.parse(storage?.getItem(STORAGE_KEY) ?? 'null'));
  } catch {
    return DEFAULT_CHOICE;
  }
}

export function saveChoice(choice, storage = globalThis.localStorage) {
  const c = normalChoice(choice);
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(c));
  } catch {
    // private mode or full: the choice lasts for this page only
  }
  return c;
}
