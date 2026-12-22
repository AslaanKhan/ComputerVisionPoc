// Names people type: a person's display name, an org's, a site's, a group's, a role's, a key's.
// users.display_name holds 1-100 characters (migration 0018); every schema that takes a person's name uses
// DISPLAY_NAME_MAX, so the cap changes in one place. No name may carry a control character: a name ends up
// in email subjects, audit rows and log lines, where a line break would start a new line.
import { z } from 'zod';

/** The most characters a display name may have. */
export const DISPLAY_NAME_MAX = 100;

/** C0 and C1 control characters: line breaks, tabs, NUL, escape codes, DEL, NEL. */
export const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/** The plain-English issue for a name with a control character. */
export const NO_CONTROL_MESSAGE = 'Remove line breaks, tabs and other hidden characters.';

/**
 * The given string schema, refusing any control character (checked after its own trim, so a trailing
 * line break is trimmed away, not refused).
 * @template {z.ZodType<string>} S @param {S} schema
 */
export const withoutControl = (schema) => schema.refine((s) => !CONTROL_CHARS.test(s), { message: NO_CONTROL_MESSAGE });

/** A trimmed name of 1..max characters with no control characters. @param {number} max */
export const plainName = (max) => withoutControl(z.string().trim().min(1).max(max));

/** The text on one line: each run of control characters becomes one space. @param {string} text */
export const oneLine = (text) => String(text).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/ {2,}/g, ' ').trim();
