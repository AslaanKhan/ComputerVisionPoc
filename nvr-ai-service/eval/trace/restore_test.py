"""Does restoration help or hurt face matching? A controlled test on our own entrance faces.

Ground truth without labels:
- reference: each entrance tracklet's best aligned face (112x112, SFace's 5-point alignment);
- probe: a *different* frame's face of the same tracklet, degraded to what a far camera gives
  (shrunk 4x to 28 px, slight blur, JPEG quality 40);
- impostors: references of other entrance tracklets (de-duplicated: pairs whose references already match
  above 0.5 are skipped, since one person can enter twice).
For every method the probe is restored, then SFace compares it with all references. Reported: genuine and
impostor score distributions, the share of impostors above OpenCV's 0.363 line, and rank-1 identification.
Also the same on probes that were not degraded (real recorded quality), to see whether restorers move them.
Before/after pictures (labelled) go to nvr-lab-testset/trace-sim/restore/.
"""
from __future__ import annotations

import json
import pickle
import time
from pathlib import Path

import cv2
import numpy as np

import cues
import restore

SIM = Path(__file__).resolve().parents[3] / 'nvr-lab-testset' / 'trace-sim'
OUT = SIM / 'restore'


def degrade(bgr: np.ndarray) -> np.ndarray:
    small = cv2.resize(cv2.GaussianBlur(bgr, (0, 0), 0.8), (28, 28), interpolation=cv2.INTER_AREA)
    ok, enc = cv2.imencode('.jpg', small, [cv2.IMWRITE_JPEG_QUALITY, 40])
    return cv2.imdecode(enc, cv2.IMREAD_COLOR)


def to112(bgr: np.ndarray) -> np.ndarray:
    return cv2.resize(bgr, (112, 112), interpolation=cv2.INTER_CUBIC if bgr.shape[0] < 112 else cv2.INTER_AREA)


def entrance_faces(min_faces: int = 2) -> list[dict]:
    out = []
    for p in sorted((SIM / 'tracks').glob('service-area-*-full.pkl')):
        res = pickle.loads(p.read_bytes())
        for t in res['tracks']:
            fs = sorted(t['faces'], key=cues.face_quality, reverse=True)
            if len(fs) >= min_faces and fs[0]['px'] >= 70:
                out.append({'key': f"{p.stem}:{t['tid']}", 'ref': fs[0], 'probe': fs[1]})
    return out


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    rec = cv2.FaceRecognizerSF.create(str(cues.MODELS / 'face_recognition_sface_2021dec.onnx'), '')

    def feat(bgr):
        f = rec.feature(bgr).reshape(-1)
        return f / (np.linalg.norm(f) + 1e-9)

    people = entrance_faces()
    refs = np.stack([feat(p['ref']['aligned_bgr']) for p in people])
    same = refs @ refs.T
    methods = {
        'none (bicubic)': lambda x: to112(x),
        'classic (denoise+sharpen)': lambda x: restore.classic(to112(x)),
    }
    gens = {}
    for name in ('esrgan', 'gfpgan', 'codeformer'):
        try:
            gens[name] = restore.Generative(name)
        except Exception as err:  # noqa: BLE001 - reported, the test goes on without it
            print('could not load', name, err)
    if 'esrgan' in gens:
        methods['Real-ESRGAN x4 (generative)'] = lambda x: to112(gens['esrgan'](x))
    if 'gfpgan' in gens:
        methods['GFPGAN 1.4 (generative)'] = lambda x: to112(gens['gfpgan'](to112(x)))
    if 'codeformer' in gens:
        methods['CodeFormer (generative)'] = lambda x: to112(gens['codeformer'](to112(x)))
    results = {'people': len(people)}
    for cond in ('degraded', 'as recorded'):
        for mname, fn in methods.items():
            gen, imp, rank1, ms = [], [], 0, 0.0
            for i, p in enumerate(people):
                src = p['probe']['aligned_bgr']
                x = degrade(src) if cond == 'degraded' else src
                t0 = time.perf_counter()
                y = fn(x)
                ms += time.perf_counter() - t0
                s = refs @ feat(y)
                gen.append(float(s[i]))
                others = [j for j in range(len(people)) if j != i and same[i, j] < 0.5]
                imp.extend(float(s[j]) for j in others)
                rank1 += int(all(s[i] > s[j] for j in others))
                if i < 6:
                    tag = mname.split(' ')[0]
                    lab = restore.labelled(cv2.resize(y, (224, 224)), restore.LABEL) if 'generative' in mname else cv2.resize(y, (224, 224))
                    cv2.imwrite(str(OUT / f'{cond[:3]}-{i}-{tag}.jpg'), lab)
                    if mname.startswith('none'):
                        cv2.imwrite(str(OUT / f'{cond[:3]}-{i}-input.jpg'), cv2.resize(x, (224, 224), interpolation=cv2.INTER_NEAREST))
            gen_a, imp_a = np.array(gen), np.array(imp)
            results[f'{cond} | {mname}'] = {
                'genuine_mean': round(float(gen_a.mean()), 3), 'genuine_over_0363': round(float((gen_a > 0.363).mean()), 3),
                'impostor_mean': round(float(imp_a.mean()), 3), 'impostor_p99': round(float(np.percentile(imp_a, 99)), 3),
                'impostor_over_0363': round(float((imp_a > 0.363).mean()), 4), 'rank1': round(rank1 / len(people), 3),
                'ms_per_face': round(ms / len(people) * 1000, 1)}
            print(cond, '|', mname, results[f'{cond} | {mname}'], flush=True)
    (SIM / 'state' / 'restore-test.json').write_text(json.dumps(results, indent=1))


if __name__ == '__main__':
    main()
