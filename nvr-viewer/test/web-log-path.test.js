// Request paths in logs never carry a secret token (spec §10.8): guest links, invitations, first-run setup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loggablePath } from '../src/web/log-path.js';

test('the token of a guest link, an invitation and the setup link is hidden', () => {
  assert.equal(loggablePath('/s/abcDEF123_-xyz'), '/s/***');
  assert.equal(loggablePath('/api/invitations/tok123'), '/api/invitations/***');
  assert.equal(loggablePath('/api/invitations/tok123/accept'), '/api/invitations/***/accept');
  assert.equal(loggablePath('/api/setup/tok123'), '/api/setup/***');
  assert.equal(loggablePath('/api/setup/tok123/complete'), '/api/setup/***/complete');
});

test('other paths are logged as they are', () => {
  assert.equal(loggablePath('/api/nvrs/ab12cd34/cameras'), '/api/nvrs/ab12cd34/cameras');
  assert.equal(loggablePath('/s'), '/s');
  assert.equal(loggablePath(''), '');
});
