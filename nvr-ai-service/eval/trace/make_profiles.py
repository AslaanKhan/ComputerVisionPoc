"""Build local profile pages for traced people: the Full-view identity that holds the entrance sighting at each
given time (cam 1, HH:MM:SS), with a multi-frame fused face (classic, real pixels only) and a CodeFormer face that
is stamped 'AI-enhanced (guessed detail)' and only shown, never matched.

  python make_profiles.py --windows 0 10:11:51 10:07:54 10:00:47
"""
from __future__ import annotations

import argparse
from datetime import datetime

import analyze
import cues
import link
import profile_page
import restore
from sheets import sheet


def identity_for(idents: list[list[link.Tl]], when: str) -> list[link.Tl] | None:
    for m in idents:
        for t in m:
            if t.cam == 1 and datetime.fromtimestamp(t.t0).strftime('%H:%M:%S') == when:
                return m
    return None


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('times', nargs='+')
    ap.add_argument('--windows', default='0')
    ap.add_argument('--accept', type=float, default=3.0)
    args = ap.parse_args()
    raw = analyze.load_all({int(x) for x in args.windows.split(',')})
    tls = link.stitch(link.dedupe_chunks(raw))
    w = link.calibrate(tls)
    cam_map = link.learn_map(link.candidate_pairs(tls, w, -99.0), sure=3.0)
    link.OVERLAPPING.update({tuple(int(x) for x in k.split('-')) for k, e in cam_map.items() if e['kind'] == 'overlap'})
    idents = link.cluster_full(tls, w, args.accept)
    files = profile_page.files_index()
    gen = restore.Generative('codeformer')
    for n, when in enumerate(args.times, 1):
        member = identity_for(idents, when)
        if member is None:
            print(when, 'no entrance sighting at that time')
            continue
        start = next(t for t in member if t.cam == 1)
        hops = [link.Hop(t, 0.0 if t is start else link.score(start, t, w)[0],
                         'start (entrance)' if t is start else link.score(start, t, w)[1], link.gap(start, t)) for t in member]
        faces = sorted([f for t in member for f in t.faces], key=lambda f: -f['px'])
        ai = fused = None
        if faces:
            ai = restore.labelled(gen(faces[0]['aligned_bgr']))[:, :, ::-1].copy()
            fused = restore.fusion([f['aligned_bgr'] for f in faces[:5]])[:, :, ::-1].copy()
            if cues.sharpness(fused) < cues.sharpness(faces[0]['aligned_bgr'][:, :, ::-1].copy()):
                fused = None   # fusion blurs when the frames differ in pose; show it only when it is sharper
        note = (f'Full-view identity from the entrance at {when}, {len(member)} sightings on '
                f'{len({t.cam for t in member})} cameras. Internal research; links are automatic and need a person to check them. '
                'Faces as recorded; a multi-frame fusion is shown only when it came out sharper than the best frame.')
        path = profile_page.build(f'P-{when.replace(":", "")}', hops, files, note, ai, fused)
        _, pics = analyze.trace_rows([h for h in sorted(hops, key=lambda h: h.tl.t0)], 'profile')
        sheet(pics, link.SIM / 'sheets' / f'check-profile-{when.replace(":", "")}.jpg', f'Profile {when} (visual check)')
        print(when, len(member), sorted({t.cam for t in member}), path)


if __name__ == '__main__':
    main()
