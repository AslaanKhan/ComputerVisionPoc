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

/** 400 VALIDATION in the standard shape: details.issues [{path, message}], the first message as the error. */
export const invalid = (issues) => fail(400, 'VALIDATION', issues[0].message, { issues });

/** 204, no body. */
export const noContent = () => ({ status: 204, body: null });
