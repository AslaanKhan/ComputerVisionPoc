// The API envelope for the UI test mocks (spec §12.1): { success, data, error, code?, details? }.
// For tests only; nothing under public/ imports it.

/** A success answer. */
export const ok = (data, status = 200) => ({ status, body: { success: true, data } });

/**
 * A refusal with its code (and details when the route gives them). As on the real server
 * (src/web/http-utils.js), a VALIDATION without details carries its message as the one issue (§12.9).
 */
export const fail = (status, code, error, details) => {
  const shown = details ?? (code === 'VALIDATION' ? { issues: [{ path: '', message: error }] } : undefined);
  return { status, body: { success: false, data: null, error, code, ...(shown ? { details: shown } : {}) } };
};

/**
 * 400 VALIDATION in the standard shape: details.issues [{path, message}], the first message as the error (as a
 * service's own refusal, src/tenancy/errors.js invalid(path, message)).
 */
export const invalid = (issues) => fail(400, 'VALIDATION', issues[0].message, { issues });

/** 400 VALIDATION from a schema (fromZod, parseBody): the general words as the error, each field's issue in details. */
export const schemaInvalid = (issues) => fail(400, 'VALIDATION', 'Some details are not valid.', { issues });

/** 403 NOT_IN_PLAN for a feature the plan leaves out (fromDeny: details.feature; the server's words). */
export const notInPlan = (feature) => fail(403, 'NOT_IN_PLAN', 'The request was refused.', { feature });

/** 204, no body. */
export const noContent = () => ({ status: 204, body: null });
