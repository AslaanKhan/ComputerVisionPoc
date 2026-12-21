"""Pick a few still frames out of a short exported MP4 (Hikvision HEVC) with PyAV.

Frames before the first keyframe are skipped (a stream copy can start mid-GOP, and those decode
with grey smears). Wanted offsets are seconds after that first keyframe.
"""
from __future__ import annotations

from pathlib import Path

import av
from PIL import Image

JPEG_QUALITY = 92                                          # as sample_frames.py


def grab(path: Path, offsets: tuple[float, ...]) -> list[tuple[float, Image.Image]]:
    """[(offset seconds after the first keyframe, picture)] for each offset the clip reaches."""
    wanted = sorted(offsets)
    out: list[tuple[float, Image.Image]] = []
    with av.open(str(path)) as box:
        stream = box.streams.video[0]
        stream.codec_context.thread_type = 'AUTO'
        first = None
        for packet in box.demux(stream):
            try:
                frames = packet.decode()
            except av.error.InvalidDataError:
                continue
            for frame in frames:
                if frame.time is None:
                    continue
                if first is None:
                    if not frame.key_frame:
                        continue
                    first = frame.time
                rel = frame.time - first
                while wanted and rel >= wanted[0]:
                    out.append((round(rel, 3), frame.to_image()))
                    wanted.pop(0)
            if not wanted:
                break
    return out


def save(img: Image.Image, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.stem + '.tmp.jpg')
    img.save(tmp, quality=JPEG_QUALITY)
    tmp.replace(dest)
