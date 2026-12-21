// Faces in the lab: YuNet finds faces in close-ups cut from the full-size video (the heads of the
// people being followed, around other moving areas, and now and then the four quarters for anyone
// else), SFace reads each one, and the face book groups them by person (face-book.js has the rules
// that keep different people apart). Each read face is tied to the person whose head it is, and
// every accepted face goes through acceptFace: the group's picture for the panel, and the findings
// database when there is one.
import { faceAreas, headArea, landmarksInBox, pickPeople } from './faces.js';
import { personOfFace } from './people.js';
import { scanAreas } from './room-scan.js';
import { jpegOf } from './thumbs.js';

export const MIN_READ_PX = 30; // smaller faces are shown but not read: too few pixels to tell people apart
const FACE_GAP_MS = 100; // faces are looked for this often while there are people or movement
const FACE_IDLE_MS = 2000; // and this often when there are neither
const FACE_WIDE_MS = 4000; // the four quarters are looked at this often, for faces of people not found yet
const FACE_PEOPLE_PER_LOOK = 4; // heads share one finding run, four to a picture (engine-faces.js)
const SHARP_MAX_AGE_MS = 800; // a person's head is cut from their sharpest frame of this long ago at most
const QUARTERS = scanAreas(2).slice(1);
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
  if (!best) return { crop: headArea(p, video.videoWidth, video.videoHeight), personId: p.id, seq: nowSeq, nowSeq };
  const crop = headArea(best.box, video.videoWidth, video.videoHeight);
  return { crop: { ...crop, source: { bitmap: best.bitmap, region: best.region } }, personId: p.id, seq: best.seq, nowSeq, sharp: true };
}

/**
 * @param {{ shared: object, camera: { key: string | null, name: string }, storing: () => boolean,
 *   wallClock: () => number, onFaceRead?: (read: { personId: number, seq: number | null, landmarks: number[][] | null }) => void }} options
 *   onFaceRead: a face read on a followed person (for the sighting pictures' angles)
 */
export function createFaceLayer({ shared, camera, storing, wallClock, onFaceRead = () => {} }) {
  const s = {
    found: [], nextAt: 0, ms: 0, engine: '', failures: 0, stopped: false, note: '', wideAt: 0,
    lastLook: new Map(), tally: {}, lastPlan: '', looking: false, heads: 0, sharpHeads: 0,
  };
  const count = (key) => { s.tally = { ...s.tally, [key]: (s.tally[key] ?? 0) + 1 }; };

  const due = (now) => !s.stopped && now >= s.nextAt;

  /**
   * Where to look this time, or null (nothing to look at: wait a while). People are the people
   * being followed and the people the room scan lists (sitting still); each gets a turn.
   * @param {{ video: HTMLVideoElement, people: object[], roomPeople: object[], areas: object[], sampler?: object }} scene
   *   sampler: the sharpest recent frames of the people followed
   * @returns {{ crops: object[], kind: string, heads?: object[] } | null} heads: per crop, the followed
   *   person it is (personId, the frame used `seq`, the frame current at planning `nowSeq`), or none
   */
  function plan(now, { video, people, roomPeople, areas, sampler }) {
    if (!video.videoWidth || !video.videoHeight) return null;
    if (now >= s.wideAt) {
      s.wideAt = now + FACE_WIDE_MS;
      return { crops: QUARTERS, kind: 'the four quarters' };
    }
    // A listed (sitting) person who is also being followed is looked at once, as the followed person.
    const sitting = roomPeople.filter((it) => !people.some((p) => centreInside(it, p)));
    const all = [
      ...people.map((p) => ({ key: `p${p.id}`, box: p, person: p })),
      ...sitting.map((it) => ({ key: `r${Math.round(it.x * 100)},${Math.round(it.y * 100)}`, box: it, person: null })),
    ];
    if (all.length) {
      const picks = pickPeople(all, s.lastLook, FACE_PEOPLE_PER_LOOK);
      s.lastLook = new Map([...s.lastLook, ...picks.map((p) => [p.key, now])].filter(([key]) => all.some((p) => p.key === key)));
      const heads = picks.map((p) => (p.person ? headCrop(p.person, sampler, video, now)
        : { crop: headArea(p.box, video.videoWidth, video.videoHeight), personId: null }));
      s.sharpHeads += heads.filter((h) => h.sharp).length;
      s.heads += heads.length;
      return {
        crops: heads.map((h) => h.crop),
        heads,
        kind: `${picks.length === 1 ? 'a head' : 'heads'} of ${all.length === 1 ? 'the person' : `${all.length} people`}`,
      };
    }
    const around = faceAreas(areas);
    if (around.length) return { crops: around.map((a) => a.crop), kind: 'moving areas' };
    s.nextAt = now + FACE_IDLE_MS;
    return null;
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

  /** The faces of one look: grouped (never two in one group), tied to people, and labelled for drawing. */
  function sortFaces(found, peopleTracker, now, heads = []) {
    const people = peopleTracker.list(now);
    const readable = [];
    const shown = found.map((f) => {
      const box = { x: f.x, y: f.y, w: f.w, h: f.h };
      count('seen');
      if (f.turned) { count('turned'); return { ...box, who: '', why: `turned away? (${f.sizePx} px)` }; }
      if (!f.embedding) { count('small'); return { ...box, who: '', why: `face, too small (${f.sizePx} px)` }; }
      // A face in a followed person's head close-up is theirs (it may come from an earlier frame,
      // where today's boxes would not fit); other faces go to the person whose head is there.
      const personId = heads[f.area]?.personId ?? personOfFace(f, people);
      readable.push({ f, personId, forbid: forbidden(personId, peopleTracker, now) });
      return box;
    });
    const results = shared.book.addFrame(readable.map(({ f, forbid }) => ({
      embedding: f.embedding, sizePx: f.sizePx, score: f.score, sharpness: f.sharpness, forbid,
    })), now);
    let r = 0;
    return found.map((f, i) => {
      if (!f.embedding || f.turned) return shown[i];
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
      if (personId !== null) {
        peopleTracker.linkFace(personId, match.id);
        onFaceRead({ personId, seq: heads[f.area]?.personId === personId ? heads[f.area].seq : null, landmarks: f.landmarks ?? null });
      }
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
      Object.assign(s, { engine, failures: 0, note: '', lastPlan: plannedLook.kind });
    } catch (err) {
      if (!isCurrent()) return;
      s.failures += 1;
      s.note = `Face finding failed: ${err.message}`;
      if (s.failures >= MAX_FAILURES) s.stopped = true;
    } finally {
      s.looking = false;
      s.nextAt = performance.now() + FACE_GAP_MS;
    }
  }

  return Object.freeze({ due, plan, look, state: () => s, clearFound: () => { s.found = []; } });
}
