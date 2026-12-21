"""Faces (YuNet + SFace, the AI service's ONNX files through OpenCV), sharpness and clothes colours.

Thresholds follow the browser lab (public/js/lab/faces.js, face-book.js, sharpness.js, appearance.js).
"""
from __future__ import annotations

from pathlib import Path

import cv2
import numpy as np

MODELS = Path(__file__).resolve().parents[2] / 'models'
SAME_PERSON = 0.363          # SFace cosine (OpenCV's recommended threshold; lab SAME_PERSON)
FACE_MIN_PX = 40             # lab START.px
FACE_MIN_SCORE = 0.85
HEAD_SHARE = 0.45            # top part of a person box searched for the face
HUE_BANDS = [(15, 'red'), (45, 'orange'), (70, 'yellow'), (160, 'green'), (200, 'cyan'), (255, 'blue'),
             (290, 'purple'), (345, 'pink'), (360, 'red')]
GREYS = ['black', 'dark grey', 'grey', 'white']
HUE_NAMES = ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'pink']
BINS = len(GREYS) + 2 * len(HUE_NAMES)
UPPER, LOWER, SIDES = (0.15, 0.5), (0.5, 0.9), (0.2, 0.8)


def sharpness(crop_rgb: np.ndarray, height: int = 96) -> float:
    """Variance of the Laplacian over the picture's own variance (x100), as lab/sharpness.js."""
    if crop_rgb.size == 0:
        return 0.0
    h, w = crop_rgb.shape[:2]
    scale = height / max(h, 1)
    grey = cv2.cvtColor(cv2.resize(crop_rgb, (max(3, int(w * scale)), height)), cv2.COLOR_RGB2GRAY).astype(np.float32)
    var = grey.var()
    if var < 4:
        return 0.0
    return float(cv2.Laplacian(grey, cv2.CV_32F).var() / var * 100)


class Faces:
    def __init__(self):
        self.det = cv2.FaceDetectorYN.create(str(MODELS / 'face_detection_yunet_2023mar.onnx'), '', (320, 320), 0.7, 0.3, 50)
        self.rec = cv2.FaceRecognizerSF.create(str(MODELS / 'face_recognition_sface_2021dec.onnx'), '')

    def in_person(self, frame_rgb: np.ndarray, box) -> dict | None:
        """The best face in the head part of a person box, with its SFace feature, or None."""
        x1, y1, x2, y2 = [int(round(v)) for v in box[:4]]
        h, w = frame_rgb.shape[:2]
        bw, bh = x2 - x1, y2 - y1
        hx1, hx2 = max(0, int(x1 - 0.15 * bw)), min(w, int(x2 + 0.15 * bw))
        hy1, hy2 = max(0, int(y1 - 0.1 * bh)), min(h, int(y1 + HEAD_SHARE * bh))
        head = frame_rgb[hy1:hy2, hx1:hx2]
        if head.shape[0] < FACE_MIN_PX or head.shape[1] < FACE_MIN_PX:
            return None
        bgr = cv2.cvtColor(head, cv2.COLOR_RGB2BGR)
        self.det.setInputSize((bgr.shape[1], bgr.shape[0]))
        _, faces = self.det.detect(bgr)
        if faces is None or not len(faces):
            return None
        f = max(faces, key=lambda r: r[14] * r[2] * r[3])
        size = float(min(f[2], f[3]))
        if size < FACE_MIN_PX or f[14] < FACE_MIN_SCORE:
            return None
        aligned = self.rec.alignCrop(bgr, f)
        feat = self.rec.feature(aligned).reshape(-1)
        feat = feat / (np.linalg.norm(feat) + 1e-9)
        eye_l, eye_r, nose = f[4:6], f[6:8], f[8:10]
        eye_d = float(np.linalg.norm(eye_r - eye_l)) + 1e-6
        yaw = float(abs(nose[0] - (eye_l[0] + eye_r[0]) / 2) / eye_d)    # 0 = frontal
        fx, fy = int(f[0]) + hx1, int(f[1]) + hy1
        return {'feat': feat.astype(np.float32), 'score': float(f[14]), 'px': size, 'yaw': yaw,
                'sharp': sharpness(cv2.cvtColor(aligned, cv2.COLOR_BGR2RGB)),
                'box': [fx, fy, fx + int(f[2]), fy + int(f[3])], 'aligned_bgr': aligned}


def face_quality(face: dict) -> float:
    """Higher is better: bigger, sharper, more frontal."""
    return min(face['px'], 160) / 160 + min(face['sharp'], 200) / 200 + max(0.0, 1 - face['yaw'] / 0.4)


def colour_hist(crop_rgb: np.ndarray, part: tuple[float, float]) -> np.ndarray:
    """Normalised histogram over the lab's named colours (greys, then each hue dark and light)."""
    h, w = crop_rgb.shape[:2]
    region = crop_rgb[int(part[0] * h):int(part[1] * h), int(SIDES[0] * w):int(SIDES[1] * w)]
    if region.size == 0:
        return np.zeros(BINS, np.float32)
    hsv = cv2.cvtColor(region, cv2.COLOR_RGB2HSV_FULL).reshape(-1, 3).astype(np.float32)
    hue, sat, val = hsv[:, 0] * 360 / 256, hsv[:, 1] / 255, hsv[:, 2] / 255
    bins = np.empty(len(hsv), np.int32)
    grey = (val < 0.22) | (sat < 0.2)
    bins[grey] = np.clip((val[grey] * 4).astype(np.int32), 0, 3)
    bins[val < 0.22] = 0
    band = np.searchsorted([b for b, _ in HUE_BANDS], hue, side='right')
    band = np.array([HUE_NAMES.index(HUE_BANDS[min(i, len(HUE_BANDS) - 1)][1]) for i in range(len(HUE_BANDS))])[np.clip(band, 0, len(HUE_BANDS) - 1)]
    light = (val >= 0.5).astype(np.int32)
    bins[~grey] = len(GREYS) + band[~grey] * 2 + light[~grey]
    hist = np.bincount(bins, minlength=BINS).astype(np.float32)
    return hist / max(hist.sum(), 1)


def clothes(crop_rgb: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    return colour_hist(crop_rgb, UPPER), colour_hist(crop_rgb, LOWER)


def colour_name(hist: np.ndarray) -> str:
    names = GREYS + [f'{"dark " if i % 2 == 0 else ""}{HUE_NAMES[i // 2]}' for i in range(2 * len(HUE_NAMES))]
    return names[int(np.argmax(hist))]


def hist_sim(a: np.ndarray, b: np.ndarray) -> float:
    """Histogram intersection, 0..1."""
    return float(np.minimum(a, b).sum())
