// Keeps a tenant() or system() callback inside the transaction and context it was given (spec §4.2).
//
// The callback gets only query(), and pg's extended protocol runs one statement per call, but one
// statement can still be "reset role", "commit" or "select set_config('app.org_ids', ..., false)".
// Two locks:
//   1. refuse(): statements that control the transaction or the session are refused before they run.
//      It is a lexical check (comments and strings are skipped, quoted identifiers are read), so it is
//      not the last word.
//   2. verify(): after the callback, the role, timeout, context and a per-transaction nonce must be
//      exactly what the transaction started with; if not, the caller throws and the driver rolls back.
//      A nonce set with set_config(..., true) disappears at COMMIT, so a smuggled commit is detected.
//      A smuggled COMMIT cannot be undone (what it committed stays committed); refuse() is what
//      prevents it, verify() makes sure it is never silent.
import { topLevelStatements } from './sql-scan.js';

const CONTROL = /^(begin|start|commit|end|rollback|abort|savepoint|release|prepare|set|reset|discard|do|load|listen|unlisten)\b/i;
// set_config by its plain or its quoted name ("set_config", pg_catalog."set_config"); comments in between
// were blanked to spaces.
const SET_CONFIG = /(?:^|[^\w$"])"?set_config"?\s*\(/i;
// A Unicode-escaped identifier (U&"set\005fconfig") can spell any name: none is needed here.
const UNICODE_IDENTIFIER = /(?:^|[^\w$])u&"/i;

/** A refusal: the callback tried to leave its transaction or change its context. */
export class TxGuardError extends Error {
  /** @param {string} message */
  constructor(message) { super(message); this.name = 'TxGuardError'; this.code = 'TX_GUARD'; }
}

/**
 * Throws when a statement would control the transaction or change the session's role or settings.
 * @param {string} sql
 */
export function refuse(sql) {
  if (typeof sql !== 'string') throw new TypeError('query text must be a string');
  for (const statement of topLevelStatements(sql, { keepIdentifiers: true })) {
    if (CONTROL.test(statement) || SET_CONFIG.test(statement) || UNICODE_IDENTIFIER.test(statement)) {
      throw new TxGuardError('this statement is not allowed inside db.tenant() or db.system()');
    }
  }
}

export const READ_STATE = `select current_user as role, current_setting('statement_timeout') as timeout,
  coalesce(current_setting('app.user_id', true), '') as user_id,
  coalesce(current_setting('app.org_ids', true), '') as org_ids,
  coalesce(current_setting('app.org_id', true), '') as org_id,
  coalesce(current_setting('app.tx_guard', true), '') as nonce`;

/**
 * Throws unless the transaction still has the state it started with.
 * @param {Record<string, unknown>|undefined} seen a row of READ_STATE
 * @param {{ role: string, timeout: string, userId: string, orgIds: string, writeOrgId: string, nonce: string }} expected
 */
export function verify(seen, expected) {
  const same = seen
    && seen.role === expected.role && seen.timeout === expected.timeout && seen.user_id === expected.userId
    && seen.org_ids === expected.orgIds && seen.org_id === expected.writeOrgId && seen.nonce === expected.nonce;
  if (!same) throw new TxGuardError('the transaction role or context changed inside the callback; it was rolled back');
}
