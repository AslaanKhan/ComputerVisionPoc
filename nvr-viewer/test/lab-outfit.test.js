import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayOutfit, mainColours, outfitDays, outfitDistance, SAME_OUTFIT_AT } from '../public/js/lab/outfit.js';

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 14, 9, 0, 0);
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const wear = (upper, lower, extra = []) => ({ upper: [{ rgb: upper, share: 0.7 }, ...extra], lower: [{ rgb: lower, share: 0.9 }] });
const seen = (at, colors, camera = '1a2b3c4d:1') => ({ firstAt: at, lastAt: at + 5000, camera, cameraName: camera === '1a2b3c4d:1' ? 'Service area' : null, colors });

const NAVY_SHIRT = [30, 40, 110];
const RED_SHIRT = [190, 30, 30];
const KHAKI = [170, 150, 110];

test('the main colours are the biggest share of the top and of the bottom', () => {
  const m = mainColours({ upper: [{ rgb: [1, 2, 3], share: 0.2 }, { rgb: NAVY_SHIRT, share: 0.6 }], lower: [{ rgb: KHAKI, share: 1 }] });
  assert.deepEqual([m.upper, m.lower], [NAVY_SHIRT, KHAKI]);
  assert.equal(mainColours(null), null);
  assert.equal(mainColours({ upper: [{ rgb: NAVY_SHIRT, share: 1 }], lower: [] }), null);
  assert.equal(mainColours({ upper: [{ rgb: 'navy', share: 1 }], lower: [{ rgb: KHAKI, share: 1 }] }), null);
});

test('outfits are as different as their most different part', () => {
  const a = mainColours(wear(NAVY_SHIRT, KHAKI));
  assert.equal(outfitDistance(a, a), 0);
  assert.ok(outfitDistance(a, mainColours(wear([34, 44, 116], [165, 146, 108]))) < SAME_OUTFIT_AT, 'a little lighter or darker');
  assert.ok(outfitDistance(a, mainColours(wear(RED_SHIRT, KHAKI))) > SAME_OUTFIT_AT, 'same trousers, other shirt');
  const odd = mainColours(wear([250, 250, 250], KHAKI));
  assert.deepEqual(dayOutfit([a, null, a, odd]), a, 'one odd sighting does not decide the day');
  assert.equal(dayOutfit([null]), null);
});

test('days come newest first with their cameras and times, and a repeated outfit points at the earlier day', () => {
  const days = outfitDays([
    seen(T0, wear(NAVY_SHIRT, KHAKI)),
    seen(T0 + 3600_000, wear(NAVY_SHIRT, KHAKI), '1a2b3c4d:2'),
    seen(T0 + DAY, wear(RED_SHIRT, KHAKI)),
    seen(T0 + 2 * DAY, wear([33, 42, 114], [168, 149, 112])),
    seen(T0 + 3 * DAY, null),
  ], dayOf);
  assert.deepEqual(days.map((d) => d.day), ['2026-12-17', '2026-12-16', '2026-12-15', '2026-12-14']);
  const [none, again, other, first] = days;
  assert.deepEqual([first.cameras, first.firstAt, first.lastAt, first.sightings.length], [['Service area', '1a2b3c4d:2'], T0, T0 + 3605_000, 2]);
  assert.equal(first.sightings[0].firstAt, T0 + 3600_000, 'newest sighting first');
  assert.equal(first.sameAs, null);
  assert.equal(other.sameAs, null);
  assert.equal(again.sameAs.day, '2026-12-14');
  assert.ok(again.sameAs.distance < SAME_OUTFIT_AT);
  assert.deepEqual([none.outfit, none.sameAs], [null, null], 'no colours: no hint');
  assert.deepEqual(outfitDays([], dayOf), []);
});
