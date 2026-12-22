// What the org management routes of the DB lane share (spec §12.2, §12.3, §12.9): the path patterns under
// /api/orgs/:org, a body read as "some JSON object" (the services check the fields and answer VALIDATION
// with the problems), and the resource every org route is judged on. The actor, the :org check and the
// error answers come from tenancy-route-kit.js.
import { z } from 'zod';
import { ORG } from './resolvers.js';
import { parseBody } from './auth-http.js';

const SEGMENT = '[^/]+';
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');

/**
 * The pattern of a path with :name segments, e.g. route('/api/orgs/:org/roles/:id').
 * @param {string} template @returns {RegExp}
 */
export function pathOf(template) {
  const body = template.split('/').map((part) => (part.startsWith(':') ? `(?<${part.slice(1)}>${SEGMENT})` : escape(part))).join('\\/');
  return new RegExp(`^${body}$`);
}

/** A pattern under /api/orgs/:org. @param {string} rest e.g. '/roles/:id' */
export const orgPath = (rest = '') => pathOf(`/api/orgs/:org${rest}`);

/** The access of an org route: the permission on the org of the path (the session's active org). */
export const onOrg = (perm) => Object.freeze({ perm, resource: ORG });

const AnyObject = z.record(z.string(), z.unknown());

/**
 * The JSON object of the request (the service checks its fields), or null after a 400.
 * @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res
 */
export const objectBody = (req, res) => parseBody(req, res, AnyObject);

/** A path parameter as given (percent-decoded; the services answer VALIDATION or NOT_FOUND for a bad one). */
export const param = (params, name) => {
  try {
    return decodeURIComponent(String(params[name] ?? ''));
  } catch {
    return '';
  }
};
