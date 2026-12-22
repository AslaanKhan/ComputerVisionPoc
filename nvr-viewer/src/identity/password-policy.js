// Password policy (spec §10.2, ASVS V2.1): 12 to 128 characters after NFKC normalisation, any
// characters, no composition rules; refused when it is a common breached password or contains the
// email's local part.
//
// common-passwords.txt.gz: one lowercase, NFKC-normalised password per line, sorted, deduplicated:
//   - all of "100k-most-used-passwords-NCSC.txt" (the UK NCSC's top 100,000 passwords from Have I Been
//     Pwned), and
//   - the entries of 12 or more characters from "Pwdb_top-1000000.txt" (the most common passwords
//     in public breach compilations): the long ones are the only ones the length rule lets through;
// both from SecLists (github.com/danielmiessler/SecLists, Passwords/Common-Credentials, commit
// 3075205c, MIT licence, Copyright (c) 2018 Daniel Miessler), fetched 2026-12-22. 126,979 entries.
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;
const EMAIL_PART_MIN = 3;
const LIST_FILE = new URL('./common-passwords.txt.gz', import.meta.url);

/** @type {Set<string>|null} */
let common = null;

/**
 * Loads the common-password list into memory (about 127,000 entries). Called lazily on first use;
 * the app may call it at start so the first sign-up doesn't pay for it.
 * @returns {Set<string>}
 */
export function loadCommonPasswords() {
  if (!common) common = new Set(gunzipSync(readFileSync(LIST_FILE)).toString('utf8').split('\n').filter(Boolean));
  return common;
}

/**
 * @param {string} password
 * @returns {string} the NFKC form every check and the hash use
 */
export function normalizePassword(password) {
  if (typeof password !== 'string') throw new TypeError('password must be a string');
  return password.normalize('NFKC');
}

/** Length in Unicode code points, so an emoji is one character. @param {string} s */
export const charCount = (s) => [...s].length;

const IGNORABLE_RE = /\p{Default_Ignorable_Code_Point}/gu;
const WHITESPACE_RE = /\s+/gu;

/**
 * The form a password is looked up in (the common list, the email check), never the one hashed:
 * lower case, without invisible characters (zero-width spaces, soft hyphens, …), with each run of
 * whitespace as one space and none at the ends, so none of them can disguise a refused password.
 * @param {string} normalized  a password after normalizePassword()
 */
const lookupForm = (normalized) => normalized.replace(IGNORABLE_RE, '').replace(WHITESPACE_RE, ' ').trim().toLowerCase();

/** @param {string} password @returns {boolean} */
export function isCommonPassword(password) {
  return loadCommonPasswords().has(lookupForm(normalizePassword(password)));
}

/**
 * @param {string} password
 * @param {{ email?: string }} [context]
 * @returns {{ ok: boolean, problems: Array<'too_short'|'too_long'|'common'|'contains_email'> }}
 */
export function checkPasswordPolicy(password, { email } = {}) {
  const pw = normalizePassword(password);
  const length = charCount(pw);
  if (length < PASSWORD_MIN) return { ok: false, problems: ['too_short'] };
  if (length > PASSWORD_MAX) return { ok: false, problems: ['too_long'] };
  const problems = [];
  const plain = lookupForm(pw);
  if (loadCommonPasswords().has(plain)) problems.push('common');
  const local = typeof email === 'string' ? lookupForm(email.normalize('NFKC')).split('@')[0] : '';
  if (charCount(local) >= EMAIL_PART_MIN && plain.includes(local)) problems.push('contains_email');
  return { ok: problems.length === 0, problems };
}
