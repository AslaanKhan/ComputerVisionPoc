// The API envelope for the UI test mocks (spec §12.1): { success, data, error, code?, details? }.
// For tests only; nothing under public/ imports it.

/** A success answer. */
export const ok = (data, status = 200) => ({ status, body: { success: true, data } });

/** A refusal with its code (and details when the route gives them). */
export const fail = (status, code, error, details) => ({ status, body: { success: false, data: null, error, code, ...(details ? { details } : {}) } });

/** 204, no body. */
export const noContent = () => ({ status: 204, body: null });
