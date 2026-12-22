// The lab's boxes over the replay page's video, drawn the way the Motion lab panel draws them (draw.js):
// people with their numbers and paths, named moving areas, faces with their group, the room inventory.
// Runs while "Run the lab on this video" is on; the canvas lies over the video and lets clicks through.
import { drawOverlay } from '/nvr/js/lab/draw.js';

/**
 * Where the picture sits inside the video element (letterboxed, as a video is shown), in the element's pixels.
 * @param {{ width: number, height: number }} box the element's size
 * @param {{ videoWidth: number, videoHeight: number }} video
 */
export function pictureRect(box, { videoWidth, videoHeight }) {
  if (!videoWidth || !videoHeight || !box.width || !box.height) return { x: 0, y: 0, w: box.width, h: box.height };
  const scale = Math.min(box.width / videoWidth, box.height / videoHeight);
  const w = videoWidth * scale;
  const h = videoHeight * scale;
  return { x: (box.width - w) / 2, y: (box.height - h) / 2, w, h };
}

/**
 * Draws `scene()` over `video` on `canvas` at every screen refresh until the returned function is called.
 * @param {HTMLVideoElement} video
 * @param {HTMLCanvasElement} canvas positioned over the video
 * @param {() => object | null} scene the runner's scene() (null: nothing to draw)
 * @returns {() => void} stops drawing and clears the canvas
 */
export function startOverlay(video, canvas, scene) {
  const ctx = canvas.getContext('2d');
  let frame = 0;
  let stopped = false;
  const draw = () => {
    if (stopped) return;
    frame = requestAnimationFrame(draw);
    const width = video.clientWidth;
    const height = video.clientHeight;
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, width, height);
    let s;
    try { s = scene(); } catch { s = null; } // the runner stopped meanwhile
    if (!s || !s.frameWidth) return;
    const r = pictureRect({ width, height }, video);
    ctx.translate(r.x, r.y);
    drawOverlay(ctx, {
      width: r.w, height: r.h, frameWidth: s.frameWidth, layers: s.layers,
      regions: s.regions, flow: s.flow, tracks: s.areas, people: s.people, inventory: s.room, faces: s.faces,
    });
  };
  frame = requestAnimationFrame(draw);
  return () => {
    stopped = true;
    cancelAnimationFrame(frame);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  };
}
