// HTTP side of the list versions (spec §9.3, src/repos/list-version.js): GET answers the list's version
// in the body and as an ETag; PUT names the version it was based on in If-Match. A save based on an
// older version is answered 409 STALE. A PUT without If-Match is still accepted for the legacy
// principal (JSON mode, or Postgres with sign-in off), so older pages keep working; any signed-in
// principal must send it (428). A save that adds views beyond the plan's limit is answered 409
// LIMIT_REACHED (src/tenancy/limits.js).
import { fail, ok } from './http-utils.js';

const VERSION_TAG = /^(?:W\/)?"?(\d{1,15})"?$/;

/**
 * The version a request's If-Match names: a number, null when there is no header, NaN when it is not
 * a list version.
 * @param {import('node:http').IncomingMessage} req
 * @returns {number|null}
 */
export function ifMatchVersion(req) {
  const raw = req.headers?.['if-match'];
  if (raw === undefined || raw === '') return null;
  const m = VERSION_TAG.exec(String(raw).trim());
  return m ? Number(m[1]) : Number.NaN;
}

/** @param {import('node:http').ServerResponse} res @param {number} version */
export function setListEtag(res, version) {
  res.setHeader('ETag', `"${version}"`);
}

/** @param {{ principal?: { kind?: string } }|undefined} context */
const isLegacy = (context) => !context?.principal || context.principal.kind === 'legacy';

/**
 * Saves a list with the request's precondition and answers the request either way.
 * @param {{ req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, context?: any,
 *   repo: { replace: Function, version: () => unknown }, items: readonly unknown[], key: 'views'|'tours', noun: string }} opts
 *   noun: plural words for the messages ("views", "tours")
 */
export async function saveList({ req, res, context, repo, items, key, noun }) {
  const ifMatch = ifMatchVersion(req);
  if (Number.isNaN(ifMatch)) {
    return fail(res, 400, `These ${noun} couldn't be saved: the page sent a version this server doesn't know. Reload the page and try again.`, { code: 'VALIDATION' });
  }
  if (ifMatch === null && !isLegacy(context)) {
    return fail(res, 428, `These ${noun} couldn't be saved: reload the page and try again.`, { code: 'PRECONDITION_REQUIRED' });
  }
  try {
    // A save that adds views checks the plan's limit with the request's entitlements (legacy: unlimited).
    const saved = await repo.replace(items, { ifMatch, entitlements: context?.snap?.entitlements });
    // A save based on version n made it n + 1; reading it back could see a later save instead.
    const version = ifMatch === null ? await repo.version() : ifMatch + 1;
    setListEtag(res, version);
    return ok(res, { [key]: saved, version });
  } catch (err) {
    if (err?.code === 'LIMIT_REACHED') {
      return fail(res, 409, `These ${noun} couldn't be saved: your plan's limit has been reached. Remove some first, or ask about a bigger plan.`, { code: 'LIMIT_REACHED', details: { ...err.details } });
    }
    if (err?.code !== 'STALE') throw err;
    setListEtag(res, err.current);
    return fail(res, 409, `Someone else changed the ${noun} while you were editing. Your change wasn't saved: the latest ${noun} are shown now, so you can make it again.`, { code: 'STALE', version: err.current });
  }
}

/**
 * Answers a GET of a list with its version (body and ETag). The version is read first: a save between
 * the two reads then makes the items newer than the version (the next save is answered STALE and the
 * page reloads), never older, which would let the next save overwrite a change unseen.
 * @param {import('node:http').ServerResponse} res
 * @param {{ list: () => unknown, version: () => unknown }} repo @param {'views'|'tours'} key
 */
export async function sendList(res, repo, key) {
  const version = await repo.version();
  const items = await repo.list();
  setListEtag(res, version);
  return ok(res, { [key]: items, version });
}
