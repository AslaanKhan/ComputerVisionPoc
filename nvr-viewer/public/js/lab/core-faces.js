// Faces in the lab: YuNet finds faces in close-ups of the heads of the people being followed (cut
// from the full-size video), SFace reads each one, and the face book groups them by person
// (face-book.js has the rules that keep different people apart). Only faces on a followed person are
// accepted, and only big, sure and sharp enough ones (face-gate.js): faces found anywhere else (the
// room scan's "people", the four quarters, moving areas) gave the findings groups of bean bags, phones
// and clock overlays, so those places are no longer searched. Each accepted face is tied to its person,
// and goes through acceptFace: the group's picture for the panel, and the findings database when
// there is one.
import { headArea, landmarksInBox, pickPeople } from './faces.js';
import { ownerOf, qualityProblem } from './face-gate.js';
import { jpegOf } from './thumbs.js';
import { createPause } from './watchdog.js';

export const MIN_READ_PX = 30; // smaller faces are shown but not read: too few pixels to tell people apart
const FACE_GAP_MS = 100; // faces are looked for this often while there are people or movement
const FACE_IDLE_MS = 2000; // and this often when there are neither
const FACE_PEOPLE_PER_LOOK = 4; // heads share one finding run, four to a picture (engine-faces.js)
const SHARP_MAX_AGE_MS = 800; // a person's head is cut from their sharpest frame of this long ago at most
const MAX_FAILURES = 3;
const FORBID_MS = 1000; // a person seen this recently elsewhere in the picture cannot be this face
const SURE_VOTES = 2; // a person's face group counts for that once read this many times
const THUMB_PX = 160;
const MAX_THUMBS = 200; // group pictures kept in memory (the findings database keeps them all)
const WHY = {
  taken: 'another face here is more like them',
  between: 'like two people',
  unclear: 'not sure enough',
  poor: 'not clear enough',
};
const TALLY = { noPerson: 'noPerson', small: 'small', unsure: 'notFace', blurry: 'blurry' }; // keys of the panel's counts
const NOT_KEPT = {
  small: 'too small to keep',
  unsure: 'not sure it is a face',
  blurry: 'too blurry to keep',
};

const centreInside = (a, b) => {
  const cx = a.x + a.w / 2;
  const cy = a.y + a.h / 2;
  return cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h;
};

/**
 * A followed person's head close-up: cut from their sharpest recent frame (frame-sampler.js), with
 * the head placed where the person was on that frame; from the current frame when there is none.
 */
function headCrop(p, sampler, video, now) {
  const best = sampler?.best(p.id, now, SHARP_MAX_AGE_MS);
  const nowSeq = sampler?.lastSeq(p.id) ?? null;
  const box = { x: p.x, y: p.y, w: p.w, h: p.h };
  if (!best) return { crop: headArea(p, video.videoWidth, video.videoHeight), personId: p.id, box, seq: nowSeq, nowSeq };
  const crop = headArea(best.box, video.videoWidth, video.videoHeight);
  return {
    crop: { ...crop, source: { bitmap: best.bitmap, region: best.region } }, personId: p.id, box: best.box, seq: best.seq, nowSeq, sharp: true,
  };
}

/**
 * @param {{ shared: object, camera: { key: string | null, name: string }, storing: () => boolean,
 *   wallClock: () => number, onFaceRead?: (read: { personId: number, seq: number | null, landmarks: number[][] | null }) => void }} options
 *   onFaceRead: a face read on a followed person (for the sighting pictures' angles)
 */
export function createFaceLayer({ shared, camera, storing, wallClock, onFaceRead = () => {} }) {
  const s = {
    found: [], nextAt: 0, ms: 0, engine: '', pausedUntil: 0, note: '',
    lastLook: new Map(), tally: {}, lastPlan: '', looking: false, heads: 0, sharpHeads: 0,
  };
  const count = (key) => { s.tally = { ...s.tally, [key]: (s.tally[key] ?? 0) + 1 }; };

  const pause = createPause({ failures: MAX_FAILURES });
  const due = (now) => now >= s.nextAt;

  /**
   * Where to look this time, or null (nobody followed: wait a while). Each followed (confirmed) person
   * gets a turn; up to four heads share one look.
   * @param {{ video: HTMLVideoElement, people: object[], sampler?: object }} scene
   *   sampler: the sharpest recent frames of the people followed
   * @returns {{ crops: object[], kind: string, heads: object[] } | null} heads: per crop, the followed
   *   person it is (personId, their box on the frame used, that frame `seq`, the frame current at planning `nowSeq`)
   */
  function plan(now, { video, people, sampler }) {
    if (!video.videoWidth || !video.videoHeight) return null;
    const all = people.map((p) => ({ key: `p${p.id}`, person: p }));
    if (!all.length) {
      s.nextAt = now + FACE_IDLE_MS;
      return null;
    }
    const picks = pickPeople(all, s.lastLook, FACE_PEOPLE_PER_LOOK);
    s.lastLook = new Map([...s.lastLook, ...picks.map((p) => [p.key, now])].filter(([key]) => all.some((p) => p.key === key)));
    const heads = picks.map((p) => headCrop(p.person, sampler, video, now));
    s.sharpHeads += heads.filter((h) => h.sharp).length;
    s.heads += heads.length;
    return {
      crops: heads.map((h) => h.crop),
      heads,
      kind: `${picks.length === 1 ? 'a head' : 'heads'} of ${all.length === 1 ? 'the person' : `${all.length} people`}`,
    };
  }

  /** Groups other people in the picture already carry: this face cannot be one of those. */
  function forbidden(personId, peopleTracker, now) {
    if (personId === null) return undefined;
    const others = peopleTracker.raw().filter((p) => p.id !== personId && now - p.lastAt <= FORBID_MS && p.faceGroupId !== null
      && peopleTracker.faceVotes(p, p.faceGroupId) >= SURE_VOTES);
    return others.length ? new Set(others.map((p) => p.faceGroupId)) : undefined;
  }

  /**
   * A face accepted into a group: the one place every read face goes through. The thumbnail is ours:
   * it is kept as the group's picture when it is the group's largest so far, and closed otherwise;
   * a JPEG copy is made first for the findings database.
   */
  function acceptFace({ groupId, embedding, thumb, sizePx, score, sharpness, trackId, time, landmarks }) {
    const jpeg = storing() ? jpegOf(thumb, { maxSide: THUMB_PX }) : null; // drawn now, before the bitmap may close
    const kept = shared.thumbs.get(groupId);
    if (!kept || sizePx >= kept.px) {
      kept?.bitmap.close();
      shared.thumbs.delete(groupId); // set again below, so the map stays in order of last change
      shared.thumbs.set(groupId, { bitmap: thumb, px: sizePx });
    } else {
      thumb.close();
    }
    // A long unattended run meets many people: only the latest groups keep a picture in memory.
    while (shared.thumbs.size > MAX_THUMBS) {
      const [oldest, { bitmap }] = shared.thumbs.entries().next().value;
      bitmap.close();
      shared.thumbs.delete(oldest);
    }
    if (!jpeg) return;
    jpeg.then((picture) => shared.store.addFace({
      camera: camera.key, cameraName: camera.name || undefined, trackId: trackId ?? undefined, seenAt: Math.round(time),
      sizePx: Math.max(1, Math.round(sizePx)), score: Math.min(1, Math.max(0, score)), sharpness: Math.max(0, sharpness),
      embedding: Array.from(embedding), thumb: picture ?? undefined, landmarks: landmarks ?? undefined,
    }, shared.groupRef(groupId)));
  }

  /**
   * Whether a read face may be grouped: on a followed person, and big, sure and sharp enough. Returns the
   * person's id, or the reason it is left out (its thumbnail is closed then).
   */
  function admit(f, people, head) {
    // A face in a followed person's head close-up is theirs when it sits on their box as it was on the
    // frame the close-up came from; any other face must sit on a person followed now.
    const personId = ownerOf(f, head, people);
    const problem = personId === null ? 'noPerson' : qualityProblem(f);
    if (!problem) return { personId };
    f.thumb?.close();
    count(TALLY[problem]);
    const why = problem === 'noPerson' ? 'not on a followed person' : NOT_KEPT[problem];
    return { why: `${why} (${f.sizePx} px)` };
  }

  /** The faces of one look: grouped (never two in one group), tied to people, and labelled for drawing. */
  function sortFaces(found, peopleTracker, now, heads = []) {
    const people = peopleTracker.list(now).filter((p) => p.confirmed);
    const readable = [];
    const shown = found.map((f) => {
      const box = { x: f.x, y: f.y, w: f.w, h: f.h };
      count('seen');
      if (f.turned) { count('turned'); return { ...box, who: '', why: `turned away? (${f.sizePx} px)` }; }
      if (!f.embedding) { count('small'); return { ...box, who: '', why: `face, too small (${f.sizePx} px)` }; }
      const { personId, why } = admit(f, people, heads[f.area]);
      if (why) return { ...box, who: '', why, left: true };
      readable.push({ f, personId, forbid: forbidden(personId, peopleTracker, now) });
      return box;
    });
    const results = shared.book.addFrame(readable.map(({ f, forbid }) => ({
      embedding: f.embedding, sizePx: f.sizePx, score: f.score, sharpness: f.sharpness, forbid,
    })), now);
    let r = 0;
    return found.map((f, i) => {
      if (!f.embedding || f.turned || shown[i].left) return shown[i];
      const { personId } = readable[r];
      const match = results[r];
      r += 1;
      if (match.id === null) {
        f.thumb?.close();
        count('unsure');
        count(match.why);
        return { ...shown[i], who: '', why: `unknown face: ${WHY[match.why] ?? match.why} (${f.sizePx} px)` };
      }
      count('read');
      peopleTracker.linkFace(personId, match.id);
      onFaceRead({ personId, seq: heads[f.area]?.personId === personId ? heads[f.area].seq : null, landmarks: f.landmarks ?? null });
      acceptFace({
        groupId: match.id, embedding: f.embedding, thumb: f.thumb, sizePx: f.sizePx, score: f.score, sharpness: f.sharpness,
        trackId: personId, time: wallClock(), landmarks: landmarksInBox(f),
      });
      return { ...shown[i], who: shared.book.nameOf(match.id), similarity: match.similarity, why: '', personId };
    });
  }

  /** One face look. `isCurrent()` false: the lab stopped meanwhile, and the answer is dropped. */
  async function look(detector, video, plannedLook, peopleTracker, isCurrent) {
    s.looking = true;
    try {
      const { faces: found, engine, ms: took } = await detector.faces(video, { minFaceSide: MIN_READ_PX, crops: plannedLook.crops });
      if (!isCurrent()) { found.forEach((f) => f.thumb?.close()); return; }
      s.found = sortFaces(found, peopleTracker, performance.now(), plannedLook.heads);
      s.ms = s.ms ? s.ms + (took - s.ms) * 0.2 : took;
      count('looks');
      Object.assign(s, { engine, pausedUntil: 0, note: '', lastPlan: plannedLook.kind });
      pause.ok();
      s.nextAt = performance.now() + FACE_GAP_MS;
    } catch (err) {
      if (!isCurrent()) return;
      // Several failures in a row (the AI away, or its worker being replaced): rest, then try again.
      const at = performance.now();
      const restMs = pause.failed(at);
      s.pausedUntil = restMs ? at + restMs : s.pausedUntil;
      s.note = restMs ? `Face finding paused (${err.message}); trying again in ${Math.round(restMs / 1000)} s.` : `Face finding failed: ${err.message}`;
      s.nextAt = at + Math.max(FACE_GAP_MS, restMs);
    } finally {
      s.looking = false;
    }
  }

  return Object.freeze({ due, plan, look, state: () => s, clearFound: () => { s.found = []; } });
}
