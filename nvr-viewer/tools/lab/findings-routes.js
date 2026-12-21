// HTTP for the findings database, under /lab-findings/ on the lab server (127.0.0.1 only). JSON in and
// out in the app's envelope { success, data, error }; thumbs are served as JPEG files.
// Pages from other sites cannot use it: the Host must be this computer, a sent Origin must match it,
// and writes must be application/json (which a browser will not send cross-site without asking).
import { sendJson } from '../../src/web/http-utils.js';
import {
  GROUP_ID, PERSON_ID, ROW_ID, badRequest, parseFace, parseGroupUpdate, parsePersonUpdate, parseSampleMove, parseSighting,
  parseSightingUpdate, parseTimelineQuery, rowId,
} from './findings-validate.js';

export const FINDINGS_PREFIX = '/lab-findings/';
export const MAX_BODY_BYTES = 512 * 1024;
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/;
const ID = { group: GROUP_ID.source.slice(1, -1), person: PERSON_ID.source.slice(1, -1), row: ROW_ID.source.slice(1, -1) };
const rowPath = (what) => new RegExp(`^${what}/(${ID.row})$`);

export const fail = (status, message) => Object.assign(new Error(message), { status });

export function readJson(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size <= maxBytes) parts.push(c);
      // Too big: answer now and drop the rest as it arrives (no buffering), then close the connection.
      else if (size - c.length <= maxBytes) reject(fail(413, 'Request body is too large'));
    });
    req.on('end', () => {
      if (size > maxBytes) return;
      try {
        resolve(JSON.parse(Buffer.concat(parts).toString('utf8')));
      } catch {
        reject(badRequest('Request body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

/** Refuses requests that did not come from a page on this computer's lab server. */
export function checkCaller(req) {
  const host = req.headers.host ?? '';
  if (!LOCAL_HOST.test(host)) throw fail(403, 'Only for this computer');
  const origin = req.headers.origin;
  if (origin && origin !== `http://${host}`) throw fail(403, 'Only for pages of this lab server');
  const writes = req.method === 'POST' || req.method === 'PUT';
  if (writes && !String(req.headers['content-type'] ?? '').startsWith('application/json')) throw fail(415, 'Send application/json');
}

/** PUT groups/:id — a name, a person, or a profile picture. */
function updateGroup(findings, id, change) {
  if ('name' in change) return findings.nameGroup(id, change.name);
  if ('personId' in change) return findings.attachGroup(id, change.personId);
  return findings.setGroupCover(id, change.coverSampleId);
}

/** PUT people/:id — a new name, or a profile picture. */
function updatePerson(findings, id, change) {
  return 'name' in change ? findings.renamePerson(id, change.name) : findings.setPersonCover(id, change.coverSampleId);
}

const routes = (findings) => [
  ['POST', /^faces$/, async ({ body }) => [201, await findings.addFace(parseFace(body))]],
  ['POST', /^sightings$/, async ({ body }) => [201, await findings.addSighting(parseSighting(body))]],
  ['GET', /^groups$/, async ({ url }) => [200, findings.groups({ embeddings: url.searchParams.get('embeddings') !== '0' })]],
  ['PUT', new RegExp(`^groups/(${ID.group})$`), async ({ body, m }) => [200, updateGroup(findings, m[1], parseGroupUpdate(body))]],
  ['DELETE', new RegExp(`^groups/(${ID.group})$`), async ({ m }) => [200, await findings.forgetGroup(m[1])]],
  ['GET', /^people$/, async () => [200, findings.people()]],
  ['PUT', new RegExp(`^people/(${ID.person})$`), async ({ body, m }) => [200, updatePerson(findings, Number(m[1]), parsePersonUpdate(body))]],
  ['DELETE', new RegExp(`^people/(${ID.person})$`), async ({ m }) => [200, await findings.forgetPerson(Number(m[1]))]],
  ['GET', new RegExp(`^gallery/person/(${ID.person})$`), async ({ m }) => [200, findings.gallery({ personId: Number(m[1]) })]],
  ['GET', new RegExp(`^gallery/group/(${ID.group})$`), async ({ m }) => [200, findings.gallery({ groupId: m[1] })]],
  ['PUT', rowPath('samples'), async ({ body, m }) => [200, await findings.moveSample(rowId(m[1], 'id'), parseSampleMove(body).groupId)]],
  ['DELETE', rowPath('samples'), async ({ m }) => [200, await findings.removeSample(rowId(m[1], 'id'))]],
  ['PUT', rowPath('sightings'), async ({ body, m }) => [200, findings.linkSighting(rowId(m[1], 'id'), parseSightingUpdate(body).faceGroupId)]],
  ['DELETE', rowPath('sightings'), async ({ m }) => [200, await findings.removeSighting(rowId(m[1], 'id'))]],
  ['GET', /^timeline$/, async ({ url }) => [200, findings.timeline(parseTimelineQuery(url.searchParams))]],
  ['GET', /^stats$/, async () => [200, await findings.stats()]],
];

async function sendThumb(res, findings, name) {
  const bytes = await findings.readThumb(name);
  res.writeHead(200, {
    'Content-Type': 'image/jpeg', 'Content-Length': bytes.length, 'Cache-Control': 'private, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(bytes);
}

export function sendError(res, err) {
  const status = err.status ?? 500;
  if (status === 500) process.stderr.write(`lab-findings: ${err.stack ?? err.message}\n`);
  if (res.headersSent) return res.destroy();
  if (status === 413) res.setHeader('Connection', 'close');
  return sendJson(res, status, { success: false, data: null, error: status === 500 ? 'Could not do that' : err.message });
}

/**
 * @param {ReturnType<typeof import('./findings-db.js').createFindings> | null} findings null when the database could not open
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, rest: string, url: URL) => Promise<void>}
 */
export function createFindingsHandler(findings) {
  const table = findings ? routes(findings) : [];
  return async (req, res, rest, url) => {
    try {
      checkCaller(req);
      if (!findings) throw fail(503, 'The findings database is not available; see the lab server output');
      if (req.method === 'GET' && rest.startsWith('thumbs/')) return await sendThumb(res, findings, rest.slice('thumbs/'.length));
      const route = table.find(([method, pattern]) => method === req.method && pattern.test(rest));
      if (!route) throw table.some(([, pattern]) => pattern.test(rest)) ? fail(405, 'Method not allowed') : fail(404, 'Not found');
      const body = req.method === 'POST' || req.method === 'PUT' ? await readJson(req) : null;
      const [status, data] = await route[2]({ body, url, m: route[1].exec(rest) });
      return sendJson(res, status, { success: true, data, error: null });
    } catch (err) {
      return sendError(res, err);
    }
  };
}
