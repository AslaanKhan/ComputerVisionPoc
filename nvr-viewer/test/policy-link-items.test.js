// A clip or evidence guest link reaches its own item only (security fix, 2026-12-22): the download of that
// one clip or pack, never another item of the same camera, nor the camera's live view or recordings.
// Items are leaves under their camera in the tree: { type: 'clip', clipId } and { type: 'evidence',
// evidenceId }, placed by the camera they were taken from (recorderId + cameraNo, or cameraId).
import test from 'node:test';
import assert from 'node:assert/strict';
import { can } from '../src/policy/can.js';
import { buildTree } from '../src/policy/tree.js';
import { ORG, REF, NOW, DAY, ctx, grant, snapshot, user, TREE_INPUT } from './helpers/policy-fixture.js';

const outcome = (d) => (d.allow ? 'ALLOW' : d.code);
const ALL = ['live.view', 'playback.view', 'exports.download', 'evidence.download'];

const clip = (clipId, cam = { recorderId: 'rec-1', cameraNo: 1 }) => ({ type: 'clip', orgId: ORG.id, clipId, ...cam });
const pack = (evidenceId, cam = { recorderId: 'rec-1', cameraNo: 1 }) => ({ type: 'evidence', orgId: ORG.id, evidenceId, ...cam });

const guest = (kind, item, perms = ALL) => ({
  kind: 'guest',
  shareLink: { id: 'l-1', orgId: ORG.id, kind, resources: [REF.cam11], ...(item ? { item } : {}),
    perms: new Set(perms), validUntil: NOW + DAY },
});

test('the tree places a clip or evidence pack under its camera, and refuses one it cannot place', () => {
  const tree = buildTree(TREE_INPUT);
  assert.deepEqual(tree.pathOf(clip('clip-a')).map((n) => `${n.type}:${n.id}`),
    ['org:org-acme', 'site:site-north', 'recorder:rec-1', 'camera:cam-1-1', 'clip:clip-a']);
  assert.deepEqual(tree.pathOf(pack('ev_1', { cameraId: 'cam-1-2' })).at(-1), { type: 'evidence', id: 'ev_1' });
  assert.equal(tree.pathOf(clip('clip-a', { recorderId: 'b2c3d4e5', cameraNo: 1 })).at(-2).id, 'cam-2-1');
  for (const bad of [clip(''), clip(undefined), clip(42), clip('x'.repeat(201)),
    clip('clip-a', { recorderId: 'rec-404', cameraNo: 1 }), clip('clip-a', { recorderId: 'rec-1', cameraNo: 9 }),
    { ...clip('clip-a'), orgId: 'org-other' }, pack(undefined)]) {
    assert.equal(tree.pathOf(bad), null, JSON.stringify(bad));
  }
});

test('a clip link downloads its own clip and nothing else on the camera', () => {
  const snap = snapshot();
  const link = guest('clip', { type: 'clip', id: 'clip-a' });
  const cases = [
    ['its own clip', 'exports.download', clip('clip-a'), 'ALLOW'],
    ['another clip on the same camera', 'exports.download', clip('clip-b'), 'NOT_FOUND'],
    ['the camera itself', 'exports.download', REF.cam11, 'NOT_FOUND'],
    ['live view of the camera', 'live.view', REF.cam11, 'NOT_FOUND'],
    ['playback of the camera', 'playback.view', REF.cam11, 'NOT_FOUND'],
    ['live view, asked on the clip', 'live.view', clip('clip-a'), 'PERMISSION_DENIED'],
    ['playback, asked on the clip', 'playback.view', clip('clip-a'), 'PERMISSION_DENIED'],
    ['an evidence pack of the camera', 'evidence.download', pack('ev_1'), 'NOT_FOUND'],
    ['its clip id placed under another camera', 'exports.download', clip('clip-a', { cameraId: 'cam-1-2' }), 'NOT_FOUND'],
    ['another camera', 'live.view', REF.cam12, 'NOT_FOUND'],
  ];
  for (const [name, perm, ref, want] of cases) assert.equal(outcome(can(link, perm, ref, ctx(), snap)), want, name);
});

test('an evidence link downloads its own pack and nothing else on the camera', () => {
  const snap = snapshot();
  const link = guest('evidence', { type: 'evidence', id: 'ev_1' });
  const cases = [
    ['its own pack', 'evidence.download', pack('ev_1'), 'ALLOW'],
    ['another pack on the same camera', 'evidence.download', pack('ev_2'), 'NOT_FOUND'],
    ['the camera itself', 'evidence.download', REF.cam11, 'NOT_FOUND'],
    ['a clip of the camera', 'exports.download', clip('clip-a'), 'NOT_FOUND'],
    ['a clip with the pack\'s id', 'exports.download', clip('ev_1'), 'NOT_FOUND'],
    ['live view of the camera', 'live.view', REF.cam11, 'NOT_FOUND'],
    ['playback of the camera', 'playback.view', REF.cam11, 'NOT_FOUND'],
    ['playback, asked on the pack', 'playback.view', pack('ev_1'), 'PERMISSION_DENIED'],
  ];
  for (const [name, perm, ref, want] of cases) assert.equal(outcome(can(link, perm, ref, ctx(), snap)), want, name);
});

test('a clip or evidence link that does not name its item, or names another kind, gives nothing', () => {
  const snap = snapshot();
  const cases = [
    ['a clip link without its item', guest('clip', null), clip('clip-a')],
    ['a clip link naming an evidence item', guest('clip', { type: 'evidence', id: 'clip-a' }), clip('clip-a')],
    ['an evidence link naming a clip item', guest('evidence', { type: 'clip', id: 'ev_1' }), pack('ev_1')],
    ['a clip link with an empty id', guest('clip', { type: 'clip', id: '' }), clip('clip-a')],
  ];
  for (const [name, link, ref] of cases) {
    const perm = ref.type === 'clip' ? 'exports.download' : 'evidence.download';
    assert.equal(outcome(can(link, perm, ref, ctx(), snap)), 'NOT_FOUND', name);
  }
});

test('camera and view links still work on their cameras, and reach the items under them only by their kind', () => {
  const snap = snapshot();
  const cam = guest('camera', null, ['live.view', 'playback.view']);
  assert.equal(outcome(can(cam, 'live.view', REF.cam11, ctx(), snap)), 'ALLOW');
  assert.equal(outcome(can(cam, 'playback.view', REF.cam11, ctx(), snap)), 'ALLOW');
  assert.equal(outcome(can(cam, 'exports.download', clip('clip-a'), ctx(), snap)), 'PERMISSION_DENIED');
  // A camera link that claims an item is still a camera link.
  const claims = guest('camera', { type: 'clip', id: 'clip-a' }, ALL);
  assert.equal(outcome(can(claims, 'exports.download', clip('clip-a'), ctx(), snap)), 'PERMISSION_DENIED');
});

test('members keep their rights on the items of the cameras they hold, by inheritance', () => {
  const member = snapshot({ userId: 'u-own', role: 'admin' });
  assert.equal(outcome(can(user('u-own'), 'exports.download', clip('clip-a'), ctx(), member)), 'ALLOW');
  assert.equal(outcome(can(user('u-own'), 'evidence.download', pack('ev_1'), ctx(), member)), 'ALLOW');
  const granted = snapshot({ userId: 'u-x', grants: [grant('user', 'u-x', { type: 'camera', id: 'cam-1-1' }, 'admin')] });
  assert.equal(outcome(can(user('u-x'), 'exports.download', clip('clip-a'), ctx(), granted)), 'ALLOW');
  assert.equal(outcome(can(user('u-x'), 'exports.download', clip('clip-a', { cameraId: 'cam-1-2' }), ctx(), granted)), 'NOT_FOUND');
});
