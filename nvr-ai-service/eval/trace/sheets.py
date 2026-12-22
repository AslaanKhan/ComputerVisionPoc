"""Contact sheets of person crops for a human to check (pictures stay in nvr-lab-testset/trace-sim/)."""
from __future__ import annotations

from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

CELL_H = 200
LABEL_W = 360


def _font(size: int = 16):
    try:
        return ImageFont.truetype('arial.ttf', size)
    except OSError:
        return ImageFont.load_default()


def fit(crop: np.ndarray, h: int = CELL_H) -> Image.Image:
    img = Image.fromarray(crop)
    w = max(1, int(img.width * h / max(img.height, 1)))
    return img.resize((min(w, int(h * 1.2)), h))


def sheet(rows: list[tuple[str, list[np.ndarray]]], dest: Path, title: str = '') -> Path:
    """rows: (label text, crops). One row per entry; the label may hold several lines."""
    font, big = _font(15), _font(20)
    imgs = [[fit(c) for c in crops] for _, crops in rows]
    width = LABEL_W + max([sum(i.width + 4 for i in r) for r in imgs] + [400])
    top = 34 if title else 0
    out = Image.new('RGB', (width, top + len(rows) * (CELL_H + 6)), (24, 24, 24))
    draw = ImageDraw.Draw(out)
    if title:
        draw.text((8, 6), title, fill=(255, 255, 0), font=big)
    for i, ((label, _), row) in enumerate(zip(rows, imgs)):
        y = top + i * (CELL_H + 6)
        draw.multiline_text((8, y + 6), label, fill=(230, 230, 230), font=font, spacing=3)
        x = LABEL_W
        for img in row:
            out.paste(img, (x, y))
            x += img.width + 4
    dest.parent.mkdir(parents=True, exist_ok=True)
    out.save(dest, quality=88)
    return dest
