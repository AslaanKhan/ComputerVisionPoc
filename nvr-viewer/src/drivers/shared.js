import { IsapiError } from '../isapi/client.js';

/** Errors that mean "this NVR doesn't offer that endpoint", not "the NVR is down". */
export const SOFT_ERRORS = new Set(['NOT_FOUND', 'FORBIDDEN', 'HTTP_ERROR', 'BAD_RESPONSE']);

/** @param {unknown} err @returns {boolean} */
export const isSoft = (err) => err instanceof IsapiError && SOFT_ERRORS.has(err.code);

/**
 * GETs a path and parses the body; a parse failure becomes BAD_RESPONSE.
 * @template T
 * @param {{ get: Function }} client @param {string} path @param {(body: Buffer) => T} parse
 * @returns {Promise<T>}
 */
export async function fetchParsed(client, path, parse) {
  const res = await client.get(path);
  try {
    return parse(res.body);
  } catch {
    throw new IsapiError('BAD_RESPONSE');
  }
}

/**
 * Like fetchParsed, but endpoints the NVR does not offer give `fallback`.
 * Hard errors (wrong password, NVR down) still throw.
 * @template T
 */
export async function optional(client, path, parse, fallback) {
  try {
    return await fetchParsed(client, path, parse);
  } catch (err) {
    if (isSoft(err)) return fallback;
    throw err;
  }
}

/**
 * Returns the body only if it is really a JPEG (NVRs answer errors with 200 + text).
 * @param {{ body: Buffer, headers?: Record<string, string> }} res
 * @returns {Buffer}
 */
export function requireJpeg(res) {
  const isJpeg = res.body.length >= 2 && res.body[0] === 0xff && res.body[1] === 0xd8;
  if (!isJpeg) throw new IsapiError('BAD_RESPONSE', "The recorder didn't send a picture for this camera. Try again in a moment.");
  return res.body;
}

/**
 * The app-wide stream id: camera 3 main = "301", sub = "302" (Hikvision style).
 * @param {string} streamId @returns {{ cameraNo: number, streamType: number }}
 */
export const splitStreamId = (streamId) => ({ cameraNo: Math.floor(Number(streamId) / 100), streamType: Number(streamId) % 100 });
