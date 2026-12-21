// Which way a saved face was turned, from YuNet's five landmarks (right eye, left eye, nose tip, right
// and left mouth corners: the person's own right and left), each given as 0..1 of the face box.
// - Sideways: how far the nose tip sits from the middle of the eyes, along the line through the eyes,
//   in eye distances. Facing the camera it is about 0; the nose stands out about 0.4 eye distances
//   from the face, so the offset is about 0.4·tan(angle): 0.2 is a turn of about 27°.
// - Up or down: where the nose tip sits between the eye line (0) and the mouth line (1). Facing the
//   camera it is about 0.5 (the standard face SFace aligns to: 0.49). Chin down pushes the nose
//   tip towards the mouth, chin up towards the eyes. The cameras here look down at people, so a
//   face seen from above also counts as "down".
// The angle is a hint for the gallery ("angles covered"), not a measurement.
export const ANGLES = Object.freeze(['front', 'left', 'right', 'up', 'down']);
export const SIDE_AT = 0.2; // nose offset (eye distances) from which a face counts as turned sideways
export const UP_BELOW = 0.35; // nose place between eyes and mouth below which a face counts as up
export const DOWN_ABOVE = 0.7; // and above which it counts as down

const isPoint = (p) => Array.isArray(p) && p.length === 2 && p.every((v) => typeof v === 'number' && Number.isFinite(v));

/**
 * The angle bucket of a face, or null when the landmarks cannot say (missing, or eyes on top of each other).
 * "left" and "right" are the person's own: "left" means they turned their head to their left.
 * @param {number[][] | null | undefined} landmarks five [x, y] points
 * @returns {'front' | 'left' | 'right' | 'up' | 'down' | null}
 */
export function yawOf(landmarks) {
  if (!Array.isArray(landmarks) || landmarks.length !== 5 || !landmarks.every(isPoint)) return null;
  const [rightEye, leftEye, nose, mouthR, mouthL] = landmarks;
  // The person's right eye is on the picture's left: ex > 0 for an upright face.
  const ex = leftEye[0] - rightEye[0];
  const ey = leftEye[1] - rightEye[1];
  const eyes2 = ex * ex + ey * ey;
  if (ex <= 0 || eyes2 < 1e-6) return null;
  const mid = [(rightEye[0] + leftEye[0]) / 2, (rightEye[1] + leftEye[1]) / 2];
  const along = ([x, y]) => ((x - mid[0]) * ex + (y - mid[1]) * ey) / eyes2; // towards their left eye
  const below = ([x, y]) => ((y - mid[1]) * ex - (x - mid[0]) * ey) / eyes2; // down the face
  const side = along(nose);
  const mouth = (below(mouthR) + below(mouthL)) / 2;
  const pitch = mouth > 0 ? below(nose) / mouth : null; // null: mouth not below the eyes, no up/down reading
  // A turn to the side wins over up or down: side views are the rarer, more useful pictures.
  if (Math.abs(side) >= SIDE_AT) return side > 0 ? 'left' : 'right';
  if (pitch !== null && pitch < UP_BELOW) return 'up';
  if (pitch !== null && pitch > DOWN_ABOVE) return 'down';
  return 'front';
}
