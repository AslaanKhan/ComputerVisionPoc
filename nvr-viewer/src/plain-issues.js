// The issues of a 400 VALIDATION answer (spec §12.9): one {path, message} per problem, the path in dot form
// ('' for the input as a whole) and the message in plain English. A message the schema gives is kept (as a
// sentence); zod's own wording ("Too big: expected string to have <=80 characters") is replaced. The
// rejected value is never part of an issue.

/** zod's own messages, as opposed to the ones a schema gives. */
const ZOD_WORDING = /^(Invalid|Too (small|big)|Unrecognized key)/;

/** @typedef {{ path: string, message: string }} Issue */

/** Capital first letter and a full stop. @param {string} text */
const sentence = (text) => {
  const t = text.trim();
  const capital = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
};

function tooSmall(i) {
  const n = Number(i.minimum);
  if (i.origin === 'string') return n <= 1 ? 'This is required.' : `Use at least ${n} characters.`;
  if (i.origin === 'array' || i.origin === 'set') return `Choose at least ${n}.`;
  if (i.origin === 'number' || i.origin === 'bigint') return i.inclusive === false ? `Use more than ${n}.` : `Use ${n} or more.`;
  return 'This is too small.';
}

function tooBig(i) {
  const n = Number(i.maximum);
  if (i.origin === 'string') return `Use at most ${n} characters.`;
  if (i.origin === 'array' || i.origin === 'set') return `Choose at most ${n}.`;
  if (i.origin === 'number' || i.origin === 'bigint') return i.inclusive === false ? `Use less than ${n}.` : `Use ${n} or less.`;
  return 'This is too big.';
}

/** Plain words for an issue that carries zod's own wording. */
function plainWording(i) {
  switch (i.code) {
    case 'invalid_type': return /received undefined$/.test(i.message ?? '') ? 'This is required.' : 'This is not the right kind of value.';
    case 'too_small': return tooSmall(i);
    case 'too_big': return tooBig(i);
    case 'invalid_format': return i.format === 'email' ? 'Type a valid email address.' : 'This is not in the right format.';
    case 'invalid_value': return 'Choose one of the offered values.';
    default: return 'This is not valid.';
  }
}

const joinPath = (parts) => parts.map(String).filter((p) => p !== '').join('.');

/** @returns {Issue[]} */
function issuesOfOne(i) {
  const path = joinPath(i.path ?? []);
  if (i.code === 'unrecognized_keys') {
    return (i.keys ?? []).map((key) => ({ path: joinPath([path, key]), message: 'This field is not accepted.' }));
  }
  const own = typeof i.message === 'string' && i.message.trim() !== '' && !ZOD_WORDING.test(i.message);
  return [{ path, message: own ? sentence(i.message) : plainWording(i) }];
}

/**
 * The problems of a failed zod parse as the standard issues.
 * @param {{ issues: readonly object[] }} error a ZodError, or one made by hand in its shape
 * @returns {Issue[]}
 */
export function plainIssues(error) {
  return error.issues.flatMap(issuesOfOne);
}
