// How long a person's display name may be: users.display_name holds 1-100 characters (migration 0018).
// Every schema that takes a person's name uses this, so the cap changes in one place.

/** The most characters a display name may have. */
export const DISPLAY_NAME_MAX = 100;
