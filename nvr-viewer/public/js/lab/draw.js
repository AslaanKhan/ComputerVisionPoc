// Drawing for the Motion lab: the small stage pictures in the panel, and what is drawn over the camera
// (moving areas, movement arrows, numbered moving areas and people with their paths, faces, and the
// room inventory).
// The stage pictures are written into ImageData the lab made once, so drawing allocates nothing.

export const COLORS = Object.freeze({
  region: '#f5b301', object: '#2dd4bf', track: '#f2783a', arrow: '#7dd3fc', face: '#f472b6', person: '#a3e635', text: '#0b0b0c',
});

/** Grey frame (bytes or the learned background's numbers) into an ImageData of the same size. */
export function paintGray(image, values) {
  const px = image.data;
  for (let i = 0, p = 0; i < values.length; i += 1, p += 4) {
    const v = values[i];
    px[p] = v; px[p + 1] = v; px[p + 2] = v; px[p + 3] = 255;
  }
}

/** A mask, white on a dimmed copy of the frame, so you can see what it picked out. */
export function paintMask(image, mask, gray) {
  const px = image.data;
  for (let i = 0, p = 0; i < mask.length; i += 1, p += 4) {
    const v = mask[i] ? 255 : gray[i] >> 2;
    px[p] = v; px[p + 1] = v; px[p + 2] = v; px[p + 3] = 255;
  }
}

/** Movement arrows, in the coordinates of the analysed frame times `scale`. */
export function drawArrows(ctx, vectors, scale = 1, gain = 3) {
  ctx.strokeStyle = COLORS.arrow;
  ctx.fillStyle = COLORS.arrow;
  ctx.lineWidth = Math.max(1, scale);
  for (const v of vectors) {
    const x = v.x * scale;
    const y = v.y * scale;
    const tx = x + v.dx * gain * scale;
    const ty = y + v.dy * gain * scale;
    ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(tx, ty); ctx.stroke();
    const a = Math.atan2(ty - y, tx - x);
    const head = 4 * scale;
    ctx.beginPath();
    ctx.moveTo(tx, ty);
    ctx.lineTo(tx - head * Math.cos(a - 0.5), ty - head * Math.sin(a - 0.5));
    ctx.lineTo(tx - head * Math.cos(a + 0.5), ty - head * Math.sin(a + 0.5));
    ctx.closePath(); ctx.fill();
  }
}

/** "person 82% · with cell phone, backpack" */
export function nameOf(d) {
  const score = d.score ? ` ${Math.min(99, Math.round(d.score * 100))}%` : '';
  const items = d.items?.length ? ` · with ${d.items.join(', ')}` : '';
  return `${d.label}${score}${items}`;
}

function tag(ctx, text, x, y, color) {
  ctx.font = '600 12px system-ui, sans-serif';
  const w = ctx.measureText(text).width + 8;
  const top = Math.max(0, y - 18);
  ctx.fillStyle = color;
  ctx.fillRect(x, top, w, 18);
  ctx.fillStyle = COLORS.text;
  ctx.fillText(text, x + 4, top + 13);
}

/**
 * What goes over the camera picture. Boxes are in 0..1; the canvas is the size of the shown video.
 * @param {CanvasRenderingContext2D} ctx
 * @param {{ width: number, height: number, layers: Record<string, boolean>, frameWidth: number,
 *   regions: Array<{x:number,y:number,w:number,h:number}>, tracks: Array<object>,
 *   flow: Array<{x:number,y:number,dx:number,dy:number}>, inventory: Array<object> }} scene
 */
export function drawOverlay(ctx, scene) {
  const { width, height, layers } = scene; // the caller clears the canvas
  if (layers.inventory) drawInventory(ctx, scene.inventory, width, height);
  ctx.lineWidth = 2;
  if (layers.regions) {
    ctx.setLineDash([6, 4]);
    ctx.strokeStyle = COLORS.region;
    for (const r of scene.regions) ctx.strokeRect(r.x * width, r.y * height, r.w * width, r.h * height);
    ctx.setLineDash([]);
  }
  if (layers.flow) drawArrows(ctx, scene.flow, width / scene.frameWidth);
  if (layers.tracks) drawTracks(ctx, scene.tracks, width, height);
  if (layers.people) drawPeople(ctx, scene.people ?? [], width, height);
  if (layers.faces) drawFaces(ctx, scene.faces ?? [], width, height);
}

/** Faces: pink boxes with who it is ("Face B 64%"), or why not ("too small, 31 px"). */
function drawFaces(ctx, faces, width, height) {
  ctx.save();
  ctx.lineWidth = 2;
  ctx.strokeStyle = COLORS.face;
  for (const f of faces) {
    ctx.globalAlpha = f.who ? 1 : 0.6;
    ctx.strokeRect(f.x * width, f.y * height, f.w * width, f.h * height);
    tag(ctx, f.who ? `${f.who} ${Math.round(f.similarity * 100)}%` : f.why, f.x * width, f.y * height, COLORS.face);
  }
  ctx.restore();
}

/** The room inventory: thin boxes with a small name, so the moving things stay easy to see over them. */
function drawInventory(ctx, items, width, height) {
  ctx.save();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = COLORS.object;
  ctx.font = '600 11px system-ui, sans-serif';
  for (const it of items) {
    ctx.globalAlpha = it.missedScans ? 0.45 : 0.9; // missed by the last scan: kept once more, dimmed
    ctx.strokeRect(it.x * width, it.y * height, it.w * width, it.h * height);
    const text = nameOf(it);
    const w = ctx.measureText(text).width + 6;
    const top = Math.max(0, it.y * height - 14);
    ctx.fillStyle = COLORS.object;
    ctx.fillRect(it.x * width, top, w, 14);
    ctx.fillStyle = COLORS.text;
    ctx.fillText(text, it.x * width + 3, top + 11);
  }
  ctx.restore();
}

function drawPath(ctx, trail, width, height) {
  ctx.beginPath();
  trail.forEach((p, i) => (i ? ctx.lineTo(p.x * width, p.y * height) : ctx.moveTo(p.x * width, p.y * height)));
  ctx.stroke();
}

/** People: a box each, their own path, and "P3 · Face A" (dimmed when not found for a moment). */
function drawPeople(ctx, people, width, height) {
  ctx.save();
  ctx.lineWidth = 2;
  ctx.strokeStyle = COLORS.person;
  for (const p of people) {
    ctx.globalAlpha = p.stale ? 0.45 : 1;
    ctx.strokeRect(p.x * width, p.y * height, p.w * width, p.h * height);
    drawPath(ctx, p.trail, width, height);
    tag(ctx, p.faceName ? `P${p.id} · ${p.faceName}` : `P${p.id}`, p.x * width, p.y * height, COLORS.person);
  }
  ctx.restore();
}

function drawTracks(ctx, tracks, width, height) {
  for (const t of tracks) {
    // A track not seen for a moment stays, dimmed: tracking keeps the number until it is gone for good.
    ctx.globalAlpha = t.missed ? 0.45 : 1;
    ctx.strokeStyle = COLORS.track;
    ctx.lineWidth = 2;
    drawPath(ctx, t.trail, width, height);
    tag(ctx, t.label ? `#${t.id} ${nameOf(t)}` : `#${t.id}`, t.x * width, t.y * height, COLORS.track);
  }
  ctx.globalAlpha = 1;
}
