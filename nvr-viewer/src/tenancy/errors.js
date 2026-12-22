// The one error the tenancy services throw (spec §12): a code, an HTTP status and safe details. Routes map
// it onto the response envelope as is ({ success: false, error, code, details }).

/** HTTP statuses of the service-level codes (the can() deny codes carry their own, decision.js). */
const STATUS = Object.freeze({
  VALIDATION: 400,
  NOT_FOUND: 404,
  PERMISSION_DENIED: 403,
  ESCALATION: 403,
  NOT_ENTITLED: 403,
  BUILTIN_ROLE: 403,
  LIMIT_REACHED: 409,
  LAST_OWNER: 409,
  ROLE_IN_USE: 409,
  NAME_TAKEN: 409,
  SITE_NOT_EMPTY: 409,
  STALE: 409,
});

/** Plain-English messages, consistent with the app. */
const MESSAGES = Object.freeze({
  VALIDATION: 'Some details are not valid.',
  NOT_FOUND: 'Not found.',
  PERMISSION_DENIED: 'You do not have permission to do that.',
  ESCALATION: 'You can only give permissions you have yourself.',
  NOT_ENTITLED: 'Your plan does not include some of these permissions.',
  BUILTIN_ROLE: 'Built-in roles cannot be changed. Copy it into a custom role instead.',
  LIMIT_REACHED: 'Your plan\'s limit has been reached.',
  LAST_OWNER: 'An organisation must keep at least one active Owner.',
  ROLE_IN_USE: 'This role is still in use.',
  NAME_TAKEN: 'That name is already taken.',
  SITE_NOT_EMPTY: 'Move or remove the recorders in this site first.',
  STALE: 'Someone else changed this. Reload and try again.',
});

export class TenancyError extends Error {
  /**
   * @param {string} code
   * @param {{ status?: number, details?: Record<string, unknown>, message?: string }} [options]
   */
  constructor(code, { status, details, message } = {}) {
    super(message ?? MESSAGES[code] ?? 'The request was refused.');
    this.name = 'TenancyError';
    this.code = code;
    this.status = status ?? STATUS[code] ?? 400;
    this.details = code === 'VALIDATION' ? withIssues(details, this.message) : frozen(details);
  }
}

const frozen = (details) => (details ? Object.freeze({ ...details }) : undefined);

/** VALIDATION always carries details.issues (§12.9); one at the top level ('') when no field is named. */
function withIssues(details, message) {
  if (Array.isArray(details?.issues) && details.issues.length > 0) return frozen(details);
  return Object.freeze({ ...details, issues: [{ path: '', message }] });
}

/**
 * VALIDATION about one field: the message is the error text and the one issue, at `path`.
 * @param {string} path e.g. 'roleId' or 'security.ipAllowlist'
 * @param {string} message
 * @returns {TenancyError}
 */
export function invalid(path, message) {
  return new TenancyError('VALIDATION', { message, details: { issues: [{ path, message }] } });
}

/**
 * A can() deny as a TenancyError (same code and status; the feature, if any, in details).
 * @param {import('../policy/decision.js').Deny} decision
 * @returns {TenancyError}
 */
export function fromDeny(decision) {
  const details = decision.feature ? { feature: decision.feature } : undefined;
  return new TenancyError(decision.code, { status: decision.status, details,
    message: decision.code === 'NOT_FOUND' ? MESSAGES.NOT_FOUND : undefined });
}

/**
 * A zod failure as VALIDATION, with each issue's path and message (never the rejected values).
 * @param {import('zod').ZodError} err
 * @returns {TenancyError}
 */
export function fromZod(err) {
  const issues = err.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
  return new TenancyError('VALIDATION', { details: { issues } });
}

/**
 * Parses input with a zod schema or throws VALIDATION.
 * @template T
 * @param {import('zod').ZodType<T>} schema
 * @param {unknown} input
 * @returns {T}
 */
export function parseInput(schema, input) {
  const r = schema.safeParse(input);
  if (!r.success) throw fromZod(r.error);
  return r.data;
}

/**
 * Turns the database's refusals into service errors; anything else is rethrown unchanged.
 * @param {unknown} err
 * @param {Record<string, string>} [uniqueCodes] constraint name -> code, e.g. { sites_org_id_name_key: 'NAME_TAKEN' }
 * @returns {never}
 */
export function rethrowDb(err, uniqueCodes = {}) {
  const e = /** @type {any} */ (err);
  if (e?.code === '23505' && uniqueCodes[e.constraint]) throw new TenancyError(uniqueCodes[e.constraint]);
  if (e?.code === '23505') throw new TenancyError('NAME_TAKEN');
  if (e?.code === '23503') {
    throw new TenancyError('VALIDATION', { message: 'Something this refers to does not exist here.' });
  }
  if (e?.code === '23514' && /at least one active Owner/.test(e.message ?? '')) throw new TenancyError('LAST_OWNER');
  if (e?.code === '22P02' || e?.code === '22007' || e?.code === '22008') throw new TenancyError('VALIDATION');
  throw err;
}
