"""Markdown tables for investigation/model-eval.md from results/*.json (numbers only, no pictures).

Usage: .venv\\Scripts\\python.exe make_tables.py > results/tables.md
"""
from __future__ import annotations

import json
from collections import defaultdict

from common import RESULTS, load_json

LAB_MIX = {  # per camera per second, what the lab asks of the detector (see model-eval.md)
    'whole': 5,   # whole-frame looks per second
}


def pct(v):
    return '–' if v is None else f'{100 * v:.0f}%'


def accuracy_table(path, title):
    d = load_json(path)
    rows = sorted(d['models'].items(), key=lambda kv: -kv[1]['AP50'])
    print(f"\n#### {title} ({d['frames']} frames, truth: {d['truth']})\n")
    print('| model @ input | AP50 | AP50:95 | thr | precision | recall | recall small (<64 px) | recall crowded (≥4) '
          '| false alarms / empty frame | merged pairs | both of a close pair found |')
    print('|---|---|---|---|---|---|---|---|---|---|---|')
    for name, r in rows:
        print(f"| {name.replace('-cuda', '')} | {r['AP50']:.3f} | {r['AP50_95']:.3f} | {r['threshold']:.2f} | "
              f"{pct(r['precision'])} | {pct(r['recall'])} | {pct(r['recall_small'])} | {pct(r['recall_crowd'])} | "
              f"{r['fp_per_empty_frame'] if r['fp_per_empty_frame'] is not None else '–'} | {pct(r['merge_rate'])} | "
              f"{pct(r['pairs_both_found'])} |")


def speed_table():
    rows = [json.loads(line) for line in (RESULTS / 'bench.jsonl').read_text().splitlines() if line.strip()]
    best = defaultdict(dict)
    for r in rows:
        key = (r['model'], r['size'], r.get('height', r['size']), r.get('all_trt', False))
        best[key][r['provider']] = r          # the latest run of each shape wins
    parity = load_json(RESULTS / 'parity.json') if (RESULTS / 'parity.json').exists() else {}
    fp16 = {}
    for p in RESULTS.glob('accuracy-pseudo-all*.json'):
        for name, r in load_json(p)['models'].items():
            fp16[name] = r['AP50']
    print('\n| model @ input | TRT fp32 ms (p50) | TRT fp16 ms (p50) | fp32 parity vs CPU: mean / worst IoU, boxes moved '
          '| fp16 parity vs CPU | AP50 CUDA fp32 → TRT fp16 |')
    print('|---|---|---|---|---|---|')
    for (m, s, h, alltrt), v in sorted(best.items()):
        t32, t16 = v.get('trt32'), v.get('trt16')
        shape = f'{s}' if h == s else f'{s}×{h}'
        rect = h != s   # a timing-only shape: its accuracy is the square run's
        p32 = {} if rect else parity.get(f"{m}@{s}-trt32{'-alltrt' if alltrt else ''}-parity", {})
        p16 = {} if rect or alltrt else parity.get(f'{m}@{s}-trt16', {})
        fmt = lambda p: f"{p['mean_iou']:.4f} / {p['min_iou']:.3f}, {p['boxes_moved']} of {p['boxes']}" if p else '–'
        ap32, ap16 = fp16.get(f'{m}@{s}-cuda'), fp16.get(f'{m}@{s}-trt16')
        apc = f'{ap32:.3f} → {ap16:.3f}' if ap32 is not None and ap16 is not None and not rect and not alltrt else '–'
        label = f"{m} @ {shape}{' (all in TRT)' if alltrt else ''}"
        print(f"| {label} | {t32['p50_ms'] if t32 else '–'} | {t16['p50_ms'] if t16 else '–'} | {fmt(p32)} | {fmt(p16)} | {apc} |")


if __name__ == '__main__':
    for f, t in (('accuracy-pseudo-all.json', 'All frames'), ('accuracy-pseudo-test.json', 'Held-out test block')):
        if (RESULTS / f).exists():
            accuracy_table(RESULTS / f, t)
    if (RESULTS / 'bench.jsonl').exists():
        speed_table()
