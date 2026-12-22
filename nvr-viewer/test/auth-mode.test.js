// Spec §2.2, §15.3: the sign-in mode and the startup refusals that keep a deploy from running open.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readAuthMode, AuthModeError } from '../src/web/auth-mode.js';

test('auth off on this computer is fine; on the network it needs a trusted proxy or the explicit override', () => {
  assert.equal(readAuthMode({}).mode, 'off');
  assert.equal(readAuthMode({ NVR_APP_HOST: '127.0.0.1' }).mode, 'off');
  assert.equal(readAuthMode({ NVR_APP_HOST: '::1' }).mode, 'off');
  assert.throws(() => readAuthMode({ NVR_APP_HOST: '0.0.0.0' }), (err) => err instanceof AuthModeError && /NVR_APP_ALLOW_OPEN_NO_AUTH/.test(err.message));
  assert.equal(readAuthMode({ NVR_APP_HOST: '0.0.0.0', NVR_APP_TRUST_PROXY: '1' }).warnings.length, 0);
  const open = readAuthMode({ NVR_APP_HOST: '0.0.0.0', NVR_APP_ALLOW_OPEN_NO_AUTH: '1' });
  assert.equal(open.mode, 'off');
  assert.match(open.warnings[0], /another guard/);
});

test('auth required needs Postgres, a public URL, and a trusted proxy when on the network', () => {
  const ok = { NVR_APP_AUTH: 'required', NVR_APP_STORAGE: 'postgres', NVR_APP_PUBLIC_URL: 'https://203.0.113.5/nvr' };
  assert.equal(readAuthMode(ok).mode, 'required');
  assert.throws(() => readAuthMode({ ...ok, NVR_APP_STORAGE: 'json' }), /NVR_APP_STORAGE=postgres/);
  assert.throws(() => readAuthMode({ ...ok, NVR_APP_PUBLIC_URL: '' }), /NVR_APP_PUBLIC_URL/);
  assert.throws(() => readAuthMode({ ...ok, NVR_APP_HOST: '0.0.0.0' }), /NVR_APP_TRUST_PROXY/);
  assert.equal(readAuthMode({ ...ok, NVR_APP_HOST: '0.0.0.0', NVR_APP_TRUST_PROXY: '1' }).mode, 'required');
  assert.throws(() => readAuthMode({ NVR_APP_AUTH: 'maybe' }), /off" or "required/);
});

test('passkey-only step-ups accept TOTP until NVR_APP_PASSKEY_REQUIRED_STEPUP=1 (no domain yet)', () => {
  assert.equal(readAuthMode({}).totpForPasskey, true);
  assert.equal(readAuthMode({ NVR_APP_PASSKEY_REQUIRED_STEPUP: '1' }).totpForPasskey, false);
});
