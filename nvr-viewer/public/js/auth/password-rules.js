/**
 * The new-password checks the page can make before asking the server (spec §10.2): 12 to 128
 * characters, not the email's name part, both copies the same. The server also refuses common
 * breached passwords; only it has that list. Pure, for tests.
 */

export const MIN_PASSWORD = 12;
export const MAX_PASSWORD = 128;
const STRENGTH_LABELS = Object.freeze(['Too short', 'Weak', 'Fair', 'Good', 'Strong']);

/** Length in characters as a person counts them (an emoji is one). @param {string} text */
const charCount = (text) => [...String(text ?? '').normalize('NFKC')].length;

/**
 * A rough strength for the meter: length matters most; mixing kinds of characters helps a little.
 * @param {string} password @returns {{ score: 0|1|2|3|4, label: string }}
 */
export function passwordStrength(password) {
  const length = charCount(password);
  if (length < MIN_PASSWORD) return { score: 0, label: STRENGTH_LABELS[0] };
  const kinds = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(password)).length;
  const repeats = /(.)\1{3,}/.test(password);
  let score = length >= 20 ? 3 : length >= 16 ? 2 : 1;
  if (kinds >= 3 && !repeats) score += 1;
  if (repeats) score = Math.max(1, score - 1);
  const capped = /** @type {1|2|3|4} */ (Math.min(4, score));
  return { score: capped, label: STRENGTH_LABELS[capped] };
}

/**
 * @param {string} password
 * @param {{ confirm?: string, email?: string }} [opts]
 * @returns {string} '' when fine, else what to fix
 */
export function newPasswordProblem(password, { confirm, email } = {}) {
  const length = charCount(password);
  if (!length) return 'Type a new password.';
  if (length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters. A few words in a row is easy to remember.`;
  if (length > MAX_PASSWORD) return `Use at most ${MAX_PASSWORD} characters.`;
  const name = String(email ?? '').split('@')[0].toLowerCase();
  if (name.length >= 3 && password.toLowerCase().includes(name)) return 'Don\'t use your email address in the password.';
  if (confirm !== undefined && confirm !== password) return 'The two passwords aren\'t the same.';
  return '';
}
