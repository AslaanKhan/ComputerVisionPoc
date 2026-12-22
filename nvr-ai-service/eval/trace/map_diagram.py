"""Draw the learned camera map: walk edges (arrow, median seconds, count) and overlapping views (dashed).

  python map_diagram.py [analysis.json]
Writes trace-sim/map/camera-map.png and .svg (local) and investigation/trace-sim/camera-map.json (text, committable).
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt  # noqa: E402
import networkx as nx  # noqa: E402

import link  # noqa: E402

NAMES = {1: 'Service area\n(entrance)', 2: 'Outside Sales\nCabin', 4: 'Pentry Area', 8: 'Accounts', 13: 'Conf Room\nOutside 13',
         15: 'Outside\nWashroom', 16: 'Office Entry', 17: 'Lift Area', 18: 'Open bay\n(cam 18)', 20: 'HR'}
# rough walking order through the office, left to right (positions only; edges are learned)
LAYOUT = {17: (0, 0.5), 1: (1.5, -0.4), 8: (1.5, -1.8), 16: (3, 0.5), 18: (4.5, 1.6), 20: (4.5, -1.6), 13: (6, -0.4),
          15: (7.5, 1.6), 4: (7.5, -1.6), 2: (9, 0.5)}
MIN_DRAW_N = 5            # weaker walk edges stay in the JSON only
REPO = Path(__file__).resolve().parents[3]


def main() -> None:
    src = Path(sys.argv[1]) if len(sys.argv) > 1 else link.SIM / 'state' / 'analysis.json'
    cam_map = json.loads(src.read_text(encoding='utf-8'))['map']
    g = nx.Graph()
    walks: dict[tuple[int, int], list[str]] = {}
    wn: dict[tuple[int, int], int] = {}
    overlaps = []
    for key, e in cam_map.items():
        if e['kind'] == 'walk':
            a, b = (int(x) for x in key.split('>'))
            if e['n'] < MIN_DRAW_N:
                continue
            k = tuple(sorted((a, b)))
            walks.setdefault(k, []).append(f"{a}>{b} {e['gap_p50']:.0f}s n={e['n']}")
            wn[k] = wn.get(k, 0) + e['n']
        else:
            a, b = (int(x) for x in key.split('-'))
            k = (a, b)
            overlaps.append((a, b, e))
        g.add_nodes_from(k)
    g.add_nodes_from(LAYOUT)
    pos = {n: LAYOUT.get(n, (0, -2)) for n in g}
    fig, ax = plt.subplots(figsize=(15, 8))
    for (a, b), labels in walks.items():
        nx.draw_networkx_edges(g, pos, [(a, b)], width=1 + wn[(a, b)] / 6, edge_color='#1f6f43', alpha=0.75, ax=ax)
        x, y = (pos[a][0] + pos[b][0]) / 2, (pos[a][1] + pos[b][1]) / 2
        ax.text(x, y, '\n'.join(sorted(labels)), fontsize=7, color='#1f6f43', ha='center', va='center',
                bbox=dict(boxstyle='round,pad=0.15', fc='white', ec='none', alpha=0.85))
    for a, b, e in overlaps:
        nx.draw_networkx_edges(g, pos, [(a, b)], style='dashed', width=2, edge_color='#a05a00', ax=ax)
        x, y = (pos[a][0] + pos[b][0]) / 2, (pos[a][1] + pos[b][1]) / 2 + 0.12
        ax.text(x, y, f"overlap n={e['n']}", fontsize=7, color='#a05a00', ha='center',
                bbox=dict(boxstyle='round,pad=0.15', fc='white', ec='none', alpha=0.85))
    nx.draw_networkx_nodes(g, pos, node_size=2600, node_color='#dfe8f5', edgecolors='#36507a', ax=ax)
    nx.draw_networkx_labels(g, pos, {n: NAMES.get(n, str(n)) for n in g}, font_size=8, ax=ax)
    ax.set_title('Learned camera map, 21 Dec, 3 windows (green: walks seen >= 5 times, a>b median gap; dashed: overlapping views)', fontsize=10)
    ax.axis('off')
    out = link.SIM / 'map'
    out.mkdir(parents=True, exist_ok=True)
    fig.savefig(out / 'camera-map.png', dpi=130, bbox_inches='tight')
    fig.savefig(out / 'camera-map.svg', bbox_inches='tight')
    dest = REPO / 'investigation' / 'trace-sim' / 'camera-map.json'
    dest.write_text(json.dumps({'source': src.name, 'edges': cam_map}, indent=1), encoding='utf-8')
    print(out / 'camera-map.png', dest)


if __name__ == '__main__':
    main()
