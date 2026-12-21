// People's sightings for the findings database: one row per person track, sent when the person is
// let go and at most every 10 s while they stay (the database updates the same row). Each carries
// the best 3–5 full-body pictures of the person, spread in time (a second apart or more) and, where
// faces were read, across face angles; each cut from one of the person's sharpest frames
// (frame-sampler.js), and what they wore (clothing.js) on the best one; and the face group read on
// their head. Kept for comparing outfits across days later.
import { pickSpread, yawClass } from './best-frames.js';
import { cutInside } from './detector.js';

const EVERY_MS = 10000;
const PICTURE_EVERY_MS = 700; // a new picture of a person is made at most this often…
const PICTURE_AGE_MS = 1000; // …from their sharpest frame of the last second
const PICTURE_HEIGHT = 320;
const POOL = 8; // candidate pictures kept per person (spread in time)
export const PICTURES_SENT = 5;
const PICTURE_GAP_MS = 1000;
const THUMB_MARGIN = 0.08; // of the person's size, around their box
const CUT_PENALTY = 0.6; // a person cut by the picture's edge makes a worse full-body picture
const EDGE = 0.01;

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const boxOf = (t) => ({ x: clamp01(t.x), y: clamp01(t.y), w: clamp01(t.w), h: clamp01(t.h) });
const grown = (t) => {
  const mx = t.w * THUMB_MARGIN;
  const my = t.h * THUMB_MARGIN;
  const x = clamp01(t.x - mx);
  const y = clamp01(t.y - my);
  return { x, y, w: clamp01(t.x + t.w + mx) - x, h: clamp01(t.y + t.h + my) - y };
};
const cutBottom = (t) => t.y + t.h >= 1 - EDGE;
const cutAny = (t) => t.x <= EDGE || t.y <= EDGE || t.x + t.w >= 1 - EDGE || cutBottom(t);

/** How good a full-body picture is: taller and sharper is better, cut by the frame edge worse. */
export const pictureQuality = (heightPx, sharp, cut) => heightPx * Math.sqrt(Math.max(0, sharp)) * (cut ? CUT_PENALTY : 1);

/**
 * @param {{ shared: object, camera: { key: string | null, name: string }, storing: () => boolean, testing?: () => boolean,
 *   sampler: object, link: object, pick?: (trackId: number, seq: number, kind: string) => void }} options
 *   sampler: the people's sharpest recent frames; link: the frame worker (makes the JPEGs);
 *   pick: marks a frame used for a picture (the every-frame test); testing: that test runs, so pictures are
 *   chosen (and marked) even when findings are not saved
 */
export function createSightings({ shared, camera, storing, testing = () => false, sampler, link, pick = () => {} }) {
  let pools = new Map(); // track id → candidate pictures { seq, at, wall, quality, url, outfit, heightPx, sharpness, angle }
  let triedAt = new Map(); // track id → when a picture was last made
  let sentAt = new Map(); // track id → when last sent
  let sentPictures = new Map(); // track id → Set of picture times already sent (their JPEG is not sent again)
  let angles = new Map(); // track id → Map(seq → face angle)
  const making = new Set(); // track ids with a picture being made
  let alive = new Set(); // track ids followed at the last report
  const stats = { made: 0, failed: 0 };

  const setIn = (map, id, value) => new Map(map).set(id, value);

  /** A picture from the person's sharpest recent frame, added to their candidates. */
  function makePicture(t, now) {
    const best = sampler.best(t.id, now, PICTURE_AGE_MS);
    if (!best || (pools.get(t.id) ?? []).some((c) => c.seq === best.seq)) return;
    const cut = cutInside(grown(best.box), best.region, best.bitmap.width, best.bitmap.height);
    const height = Math.min(PICTURE_HEIGHT, cut.sh);
    let bitmapP;
    try {
      bitmapP = createImageBitmap(best.bitmap, cut.sx, cut.sy, cut.sw, cut.sh, {
        resizeHeight: height, resizeWidth: Math.max(1, Math.round((cut.sw * height) / cut.sh)), resizeQuality: 'medium',
      });
    } catch {
      return;
    }
    making.add(t.id);
    const entry = best;
    bitmapP
      .then((bitmap) => link.ask('picture', { bitmap, withShoes: !cutBottom(entry.box) }, [bitmap]))
      .then(({ url, outfit }) => {
        if (!alive.has(t.id)) return;
        const candidate = {
          seq: entry.seq, at: entry.at, wall: entry.wall, url, outfit, heightPx: entry.heightPx, sharpness: entry.sharpness,
          quality: pictureQuality(entry.heightPx, entry.sharpness, cutAny(entry.box)), angle: angles.get(t.id)?.get(entry.seq) ?? null,
        };
        pools = setIn(pools, t.id, pickSpread([...(pools.get(t.id) ?? []), candidate], { count: POOL, minGapMs: PICTURE_GAP_MS }));
        stats.made += 1;
      })
      .catch(() => { stats.failed += 1; })
      .finally(() => making.delete(t.id));
  }

  /** A face read on a person (core-faces.js): the angle of the frame it came from, for their pictures. */
  function faceRead({ personId, seq, landmarks }) {
    const angle = yawClass(landmarks);
    if (seq === null || !angle) return;
    angles = setIn(angles, personId, new Map(angles.get(personId) ?? []).set(seq, angle));
    const pool = pools.get(personId);
    if (pool?.some((c) => c.seq === seq)) pools = setIn(pools, personId, pool.map((c) => (c.seq === seq ? { ...c, angle } : c)));
  }

  function send(t) {
    if (!t.firstWall || !t.lastWall) return;
    const faceGroupId = t.faceGroupId === null ? null : shared.book.dbIdOf(t.faceGroupId);
    const chosen = pickSpread(pools.get(t.id) ?? [], { count: PICTURES_SENT, minGapMs: PICTURE_GAP_MS });
    const main = chosen.reduce((a, b) => (!a || b.quality > a.quality ? b : a), null);
    const sent = sentPictures.get(t.id) ?? new Set();
    for (const c of chosen) if (!sent.has(c.wall)) pick(t.id, c.seq, 'picture');
    sentPictures = setIn(sentPictures, t.id, new Set(chosen.map((c) => c.wall)));
    if (!storing()) return; // the every-frame test without saving findings (Replay): the picks only
    shared.store.addSighting({
      camera: camera.key, cameraName: camera.name || undefined, trackId: t.id, label: 'person',
      firstAt: Math.round(t.firstWall), lastAt: Math.round(Math.max(t.firstWall, t.lastWall)),
      score: Math.min(1, t.bestScore), box: boxOf(t), colors: main?.outfit, faceGroupId: faceGroupId ?? undefined,
      thumb: main && !sent.has(main.wall) ? main.url : undefined,
      pictures: chosen.map((c) => ({
        at: Math.round(c.wall), sharpness: Math.round(c.sharpness * 10) / 10, heightPx: Math.round(c.heightPx), angle: c.angle ?? undefined,
        main: c === main, thumb: sent.has(c.wall) ? undefined : c.url,
      })),
    });
  }

  const keepAlive = (map) => ([...map.keys()].some((id) => !alive.has(id)) ? new Map([...map].filter(([id]) => alive.has(id))) : map);

  /**
   * Every frame: makes pictures, sends the people let go, and those due for their 10-second update.
   * @param {ReadonlyArray<object>} live the person tracks now
   * @param {ReadonlyArray<object>} ended the ones let go since the last call
   */
  function report(live, ended, now) {
    if (!storing() && !testing()) return;
    ended.forEach(send);
    alive = new Set(live.map((t) => t.id));
    for (const t of live) {
      if (!t.confirmed) continue;
      if (!making.has(t.id) && now - (triedAt.get(t.id) ?? -Infinity) >= PICTURE_EVERY_MS) {
        triedAt = setIn(triedAt, t.id, now);
        makePicture(t, now);
      }
      if (!sentAt.has(t.id)) { sentAt = setIn(sentAt, t.id, now); continue; } // first update in 10 s
      if (now - sentAt.get(t.id) < EVERY_MS) continue;
      sentAt = setIn(sentAt, t.id, now);
      send(t);
    }
    // Forget the people no longer followed (their pictures too).
    [sentAt, pools, triedAt, sentPictures, angles] = [sentAt, pools, triedAt, sentPictures, angles].map(keepAlive);
  }

  return Object.freeze({
    report,
    faceRead,
    stats: () => ({ ...stats, people: pools.size }),
    size: () => pools.size + sentAt.size + triedAt.size,
  });
}
