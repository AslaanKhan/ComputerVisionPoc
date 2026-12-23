// Who is signed in, as our server last said. Kept (encrypted) so the app still opens this PC's own
// recorders while the internet is down. Signing out, or a session our server ended, forgets it.
import { withLocalRecorders } from './capabilities.js';

const SIGNED_OUT = Object.freeze({ success: false, data: null, error: 'Sign in to continue.', code: 'UNAUTHENTICATED' });

/**
 * @param {{ server: { call: Function }, memory: { get: Function, set: Function },
 *   jar: { hasSession: () => boolean, clear: () => void }, shownLocalIds: () => readonly string[],
 *   onServer: (reached: boolean) => void, onRights?: () => void }} deps
 *   shownLocalIds: the local recorders the page shows on their own; onRights: what this person may do was
 *   read again or forgotten
 */
export function createAccount({ server, memory, jar, shownLocalIds, onServer, onRights = () => {} }) {
  const augmented = (me) => ({ ...me, capabilities: withLocalRecorders(me.capabilities ?? null, shownLocalIds()) });

  /** Everything our server told us about this person, forgotten. */
  function forget() {
    ['me', 'nvrs'].forEach((key) => memory.set(key, undefined));
    onRights();
  }

  function noteCapabilities(capabilities) {
    const me = memory.get('me');
    if (me) memory.set('me', { ...me, capabilities });
    onRights();
  }

  return Object.freeze({
    /** Signed in, as far as this PC knows. */
    isSignedIn: () => jar.hasSession() && Boolean(memory.get('me')),
    /** The server's own capability document (not the page's, which has the local recorders added). */
    capabilities: () => memory.get('me')?.capabilities ?? null,
    /** The active organisation, and the name of one this person is in ('' when they are not). */
    orgId: () => memory.get('me')?.capabilities?.org?.id ?? null,
    orgName: (id) => memory.get('me')?.orgs?.find((o) => o.id === id)?.name ?? '',

    /** GET /api/me: from the server, or as last known while it does not answer. */
    async me() {
      let got;
      try {
        got = await server.call('GET', '/api/me');
      } catch {
        onServer(false);
        const known = jar.hasSession() ? memory.get('me') : null;
        return known ? { status: 200, json: { success: true, data: augmented(known), error: null } } : { status: 401, json: SIGNED_OUT };
      }
      onServer(true);
      if (got.status === 401) forget();
      if (!got.json?.success) return got;
      if (memory.get('me')?.user?.id && memory.get('me').user.id !== got.json.data.user?.id) forget();
      memory.set('me', got.json.data);
      onRights();
      return { ...got, json: { ...got.json, data: augmented(got.json.data) } };
    },

    /** GET /api/me/capabilities for the active organisation. */
    async readCapabilities() {
      const got = await server.call('GET', '/api/me/capabilities');
      if (got.status === 401) forget();
      if (got.json?.success) noteCapabilities(got.json.data);
      else if (got.status === 404) noteCapabilities(null); // in no organisation any more
      else return got;
      const doc = withLocalRecorders(got.json?.success ? got.json.data : null, shownLocalIds());
      return doc ? { status: 200, headers: got.headers, json: { success: true, data: doc, error: null } } : got;
    },

    /** PUT /api/me/active-org: another organisation, so its recorders and rights are other ones. */
    async switchOrg(body) {
      const got = await server.call('PUT', '/api/me/active-org', { body });
      if (!got.json?.success) return got;
      memory.set('nvrs', undefined);
      noteCapabilities(got.json.data.capabilities);
      return { ...got, json: { ...got.json, data: { ...got.json.data, capabilities: withLocalRecorders(got.json.data.capabilities, shownLocalIds()) } } };
    },

    /** Signs out here even when the server cannot be told (its session then ends by itself). */
    async signOut() {
      await server.call('POST', '/api/auth/sign-out', { body: {} }).catch(() => null);
      jar.clear();
      forget();
      return { status: 204, json: null };
    },
  });
}
