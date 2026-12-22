"""Restoration test: do classic, multi-frame and generative restorers change face matching?

Methods per face/body crop:
- none:      the crop as recorded
- classic:   non-local-means denoise + unsharp mask (no invented detail)
- fusion:    mean of the tracklet's best aligned face crops (SFace's 5-point alignment), then classic
- esrgan:    Real-ESRGAN x4plus (BSD-3), generative
- gfpgan:    GFPGAN 1.4 (Apache-2.0; FFHQ weights), generative face restorer
- codeformer: CodeFormer (S-Lab licence, non-commercial: testing only), generative face restorer
Generative outputs are labelled "AI-enhanced (guessed detail)" on every picture and are never used for matching
outside this measurement.

Measure: SFace cosine of genuine pairs (two tracklets of one person, linked by a sure face match or a person's check)
and impostor pairs (two people seen at the same time on one camera), for each method. If a restorer raises impostor
scores towards the genuine ones, it makes different people look alike.
"""
from __future__ import annotations

from pathlib import Path

import cv2
import numpy as np
import torch

THIRD = Path(__file__).resolve().parents[3] / 'nvr-lab-testset' / 'trace-sim' / 'thirdparty' / 'restore-weights'
WEIGHTS = {'esrgan': 'RealESRGAN_x4plus.pth', 'gfpgan': 'GFPGANv1.4.pth', 'codeformer': 'codeformer.pth'}
LABEL = 'AI-enhanced (guessed detail)'
_INSTALLED = False


def classic(bgr: np.ndarray) -> np.ndarray:
    den = cv2.fastNlMeansDenoisingColored(bgr, None, 5, 5, 7, 21)
    blur = cv2.GaussianBlur(den, (0, 0), 1.2)
    return cv2.addWeighted(den, 1.6, blur, -0.6, 0)


def fusion(aligned_bgr: list[np.ndarray]) -> np.ndarray:
    """Mean of aligned 112x112 crops after a small translation fit to the first (ECC)."""
    ref = cv2.cvtColor(aligned_bgr[0], cv2.COLOR_BGR2GRAY).astype(np.float32)
    acc = [aligned_bgr[0].astype(np.float32)]
    for img in aligned_bgr[1:]:
        warp = np.eye(2, 3, dtype=np.float32)
        try:
            _, warp = cv2.findTransformECC(ref, cv2.cvtColor(img, cv2.COLOR_BGR2GRAY).astype(np.float32), warp,
                                           cv2.MOTION_TRANSLATION, (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 50, 1e-4))
        except cv2.error:
            continue
        acc.append(cv2.warpAffine(img, warp, (img.shape[1], img.shape[0]), flags=cv2.INTER_LINEAR + cv2.WARP_INVERSE_MAP).astype(np.float32))
    return classic(np.clip(np.mean(acc, 0), 0, 255).astype(np.uint8))


class Generative:
    def __init__(self, name: str, device: str = 'cuda'):
        global _INSTALLED
        import spandrel  # noqa: PLC0415
        import spandrel_extra_arches  # noqa: PLC0415
        if not _INSTALLED:
            spandrel_extra_arches.install()
            _INSTALLED = True
        self.name = name
        self.model = spandrel.ModelLoader(device=device).load_from_file(str(THIRD / WEIGHTS[name])).eval()
        self.device = device

    @torch.inference_mode()
    def __call__(self, bgr: np.ndarray) -> np.ndarray:
        img = bgr
        if self.name in ('gfpgan', 'codeformer'):
            img = cv2.resize(bgr, (512, 512), interpolation=cv2.INTER_CUBIC)   # face restorers work at 512
        x = torch.from_numpy(cv2.cvtColor(img, cv2.COLOR_BGR2RGB)).permute(2, 0, 1)[None].float().div(255).to(self.device)
        y = self.model(x)
        y = y[0] if isinstance(y, (tuple, list)) else y
        out = (y.clamp(0, 1)[0].permute(1, 2, 0).cpu().numpy() * 255).round().astype(np.uint8)
        return cv2.cvtColor(out, cv2.COLOR_RGB2BGR)


def labelled(bgr: np.ndarray, text: str = LABEL) -> np.ndarray:
    """Stamp the label in a bar sized to the picture so it stays readable when the picture is shown small."""
    out = bgr.copy()
    w = out.shape[1]
    scale = w / 560
    bar = max(18, int(w / 11))
    cv2.rectangle(out, (0, 0), (w, bar), (0, 0, 0), -1)
    cv2.putText(out, text, (int(w * 0.02), int(bar * 0.72)), cv2.FONT_HERSHEY_SIMPLEX, scale, (0, 255, 255),
                max(1, int(scale * 2)), cv2.LINE_AA)
    return out
