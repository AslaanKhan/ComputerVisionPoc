// Which read faces the lab accepts (groups and saves). A face counts only when it sits on a person the
// person detector found and is following (a confirmed track, people.js), never on its own: the room
// scan's "people" (a bean bag once became one) and faces found anywhere else in the picture (a phone,
// the clock overlay, an ear) gave the findings whole groups of things that are not faces. On top of
// that a face must be big, sure and sharp enough to be worth keeping. Plain arithmetic, no browser needed.

export const MIN_ACCEPT_PX = 36; // the face's longest side in frame pixels (faces are read from 30 px)
export const MIN_ACCEPT_SCORE = 0.8; // YuNet's own score: an ear scored 0.81, the back of a head 0.79
export const MIN_ACCEPT_SHARPNESS = 15; // the 112 × 112 reading picture (faces.js sharpness)

const SIDE_SLACK = 0.1; // of the person's width: a face may stick out this much at either side
const TOP_SLACK = 0.1; // of the person's height: a head may start this far above the box
const HEAD_PART = 0.45; // the face's centre lies in the top this-much of the person's box
const MAX_FACE_WIDTH = 1.1; // a face wider than this share of the person is not theirs

/**
 * Whether a face sits on a person: its centre in the top part of the person's box (with a little
 * slack), and not wider than the person.
 * @param {{ x: number, y: number, w: number, h: number }} face 0..1 of the frame
 * @param {{ x: number, y: number, w: number, h: number }} person 0..1 of the frame, on the same frame
 */
export function faceOnPerson(face, person) {
  if (!person || !(person.w > 0) || !(person.h > 0)) return false;
  const cx = face.x + face.w / 2;
  const cy = face.y + face.h / 2;
  const inX = cx >= person.x - SIDE_SLACK * person.w && cx <= person.x + (1 + SIDE_SLACK) * person.w;
  const inY = cy >= person.y - TOP_SLACK * person.h && cy <= person.y + HEAD_PART * person.h;
  return inX && inY && face.w <= person.w * MAX_FACE_WIDTH;
}

/**
 * The followed person a face belongs to, or null. A face found in a person's own head close-up is
 * theirs when it sits on their box as it was on the frame the close-up came from (`head.box`); any
 * other face goes to the confirmed person it sits on now, the nearest head when several fit.
 * @param {{ x: number, y: number, w: number, h: number }} face
 * @param {{ personId: number | null, box?: object } | undefined} head the close-up it was found in
 * @param {ReadonlyArray<{ id: number, confirmed?: boolean, x: number, y: number, w: number, h: number }>} people
 * @returns {number | null}
 */
export function ownerOf(face, head, people) {
  if (head?.personId !== null && head?.personId !== undefined && faceOnPerson(face, head.box)) return head.personId;
  const cx = face.x + face.w / 2;
  const cy = face.y + face.h / 2;
  let best = null;
  let bestD = Infinity;
  for (const p of people) {
    if (p.confirmed === false || !faceOnPerson(face, p)) continue;
    const d = Math.hypot((cx - (p.x + p.w / 2)) / p.w, (cy - (p.y + 0.1 * p.h)) / p.h);
    if (d < bestD) { best = p.id; bestD = d; }
  }
  return best;
}

/**
 * Why a read face is not good enough to accept, or '' when it is.
 * @param {{ sizePx: number, score: number, sharpness: number }} face
 * @returns {'' | 'small' | 'unsure' | 'blurry'}
 */
export function qualityProblem({ sizePx, score, sharpness }) {
  if (!(sizePx >= MIN_ACCEPT_PX)) return 'small';
  if (!(score >= MIN_ACCEPT_SCORE)) return 'unsure';
  if (!(sharpness >= MIN_ACCEPT_SHARPNESS)) return 'blurry';
  return '';
}
