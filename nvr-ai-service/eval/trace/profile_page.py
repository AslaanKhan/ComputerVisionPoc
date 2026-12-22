"""Local HTML profile of a traced person: best face and body pictures, clothes, timeline, links to the moments.

Local files only (nvr-lab-testset/trace-sim/profiles/<id>/index.html). Video links open the downloaded MP4
at the moment (HTML media fragment #t=<seconds>), with the camera's offset from the OSD alignment.
"""
from __future__ import annotations

import html
import json
from datetime import datetime
from pathlib import Path

import cv2
import numpy as np

import cues
import link

SIM = link.SIM
CSS = """body{font-family:system-ui,sans-serif;margin:24px;background:#111;color:#eee;max-width:1100px}
h1{font-size:22px}h2{font-size:17px;margin-top:28px;border-bottom:1px solid #333;padding-bottom:4px}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end}.row figure{margin:0}
figcaption{font-size:12px;color:#aaa;max-width:220px}img{border-radius:4px;background:#222}
table{border-collapse:collapse;width:100%;font-size:14px}td,th{border-bottom:1px solid #2a2a2a;padding:6px 8px;text-align:left}
.note{background:#2a2410;border:1px solid #5a4a10;padding:10px;border-radius:6px;font-size:13px}
.chip{display:inline-block;padding:2px 10px;border-radius:12px;background:#222;margin-right:6px}"""


def save(img_rgb: np.ndarray, dest: Path, height: int = 220) -> str:
    h, w = img_rgb.shape[:2]
    scale = height / max(h, 1)
    out = cv2.resize(img_rgb, (max(1, int(w * scale)), height), interpolation=cv2.INTER_CUBIC if scale > 1 else cv2.INTER_AREA)
    dest.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(dest), cv2.cvtColor(out, cv2.COLOR_RGB2BGR))
    return dest.name


def video_link(t: link.Tl, at: float, files: dict[str, tuple[Path, float]]) -> str | None:
    """files: tracklet file stem -> (mp4 path, clock time of its first frame)."""
    stem = t.key.split(':')[1]
    if stem not in files:
        return None
    path, start = files[stem]
    return f'{path.as_uri()}#t={max(0.0, at - start - 2):.1f}'


def build(pid: str, hops: list, files: dict, title_note: str, restored_face: np.ndarray | None = None,
          fused_face: np.ndarray | None = None) -> Path:
    root = SIM / 'profiles' / pid
    tls = [h.tl for h in hops]
    faces = sorted([f for t in tls for f in t.faces], key=cues.face_quality, reverse=True)
    crops = sorted([(c[1], t.cam, c[0], c[2]) for t in tls for c in t.crops], key=lambda x: -x[0])
    parts = [f'<!doctype html><html><head><meta charset="utf-8"><title>{pid}</title><style>{CSS}</style></head><body>',
             f'<h1>Person profile {html.escape(pid)} <span class="chip">internal research prototype</span></h1>',
             f'<p class="note">{html.escape(title_note)}</p>', '<h2>Best face pictures (as recorded)</h2><div class="row">']
    if fused_face is not None:
        name = save(fused_face, root / 'face-fused.jpg', 160)
        parts.append(f'<figure><img src="{name}"><figcaption>multi-frame fusion of the best real frames '
                     '(no invented detail)</figcaption></figure>')
    for i, f in enumerate(faces[:4]):
        name = save(f['aligned_bgr'][:, :, ::-1].copy(), root / f'face{i}.jpg', 160)
        parts.append(f'<figure><img src="{name}"><figcaption>{f["px"]:.0f} px, sharpness {f["sharp"]:.0f}, '
                     f'turn {f["yaw"]:.2f}</figcaption></figure>')
    if restored_face is not None:
        name = save(restored_face, root / 'face-ai.jpg', 160)
        parts.append(f'<figure><img src="{name}"><figcaption><b>AI-enhanced (guessed detail)</b>: for viewing only, '
                     'never used for matching</figcaption></figure>')
    parts.append('</div><h2>Best body pictures</h2><div class="row">')
    seen = set()
    for q, cam, t, crop in crops:
        if cam in seen and len(seen) < 4:
            continue
        seen.add(cam)
        name = save(crop, root / f'body{len(seen)}.jpg')
        parts.append(f'<figure><img src="{name}"><figcaption>{html.escape(str(cam))} at {datetime.fromtimestamp(t):%H:%M:%S}</figcaption></figure>')
        if len(seen) >= 5:
            break
    ups = [t.upper for t in tls if t.upper is not None]
    lows = [t.lower for t in tls if t.lower is not None]
    parts.append('</div><h2>Clothes (from the body pictures)</h2><p>')
    if ups:
        parts.append(f'<span class="chip">top: {cues.colour_name(np.mean(ups, 0))}</span>')
    if lows:
        parts.append(f'<span class="chip">bottom: {cues.colour_name(np.mean(lows, 0))}</span>')
    parts.append(f'<span class="chip">day: {datetime.fromtimestamp(tls[0].t0):%d %b %Y}</span></p>')
    parts.append('<h2>Timeline</h2><table><tr><th>Camera</th><th>From</th><th>To</th><th>How it was linked</th>'
                 '<th>Score</th><th>Recording</th></tr>')
    for h in sorted(hops, key=lambda h: h.tl.t0):
        t = h.tl
        url = video_link(t, t.t0, files)
        rec = f'<a href="{html.escape(url)}">open at this moment</a>' if url else ''
        parts.append(f'<tr><td>{html.escape(str(t.cam))}</td><td>{datetime.fromtimestamp(t.t0):%H:%M:%S}</td>'
                     f'<td>{datetime.fromtimestamp(t.t1):%H:%M:%S}</td><td>{html.escape(h.cue)}</td><td>{h.score:.1f}</td><td>{rec}</td></tr>')
    parts.append('</table><p class="note">Links found automatically; a person must check them before anything is '
                 'done with this profile. Pictures and video stay on this PC.</p></body></html>')
    root.mkdir(parents=True, exist_ok=True)
    (root / 'index.html').write_text('\n'.join(parts), encoding='utf-8')
    return root / 'index.html'


def files_index() -> dict[str, tuple[Path, float]]:
    import pickle  # noqa: PLC0415
    out = {}
    for p in (SIM / 'tracks').glob('*-full.pkl'):
        res = pickle.loads(p.read_bytes())
        out[Path(res['file']).stem] = (Path(res['file']).resolve(), res['start'])
    return out


if __name__ == '__main__':
    print(json.dumps({k: str(v[0]) for k, v in list(files_index().items())[:3]}, indent=1))
