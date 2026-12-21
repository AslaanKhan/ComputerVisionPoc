"""OSNet body re-ID (torchreid model code, MIT; weights trained on MSMT17, a non-commercial dataset: testing only).

The model files and weights live in nvr-lab-testset/trace-sim/thirdparty/ (downloaded, pinned, checked);
the weights are loaded with torch.load(weights_only=True).
"""
from __future__ import annotations

import importlib.util
from pathlib import Path

import cv2
import numpy as np
import torch

ROOT = Path(__file__).resolve().parents[3]
THIRD = ROOT / 'nvr-lab-testset' / 'trace-sim' / 'thirdparty'
WEIGHTS = {
    'osnet_ain_x1_0': THIRD / 'osnet-weights' / 'osnet_ain_x1_0_msmt17_combineall.pth',
    'osnet_x1_0': THIRD / 'osnet-weights' / 'osnet_x1_0_msmt17.pth',
}
SIZE = (128, 256)  # w, h
MEAN = np.array([0.485, 0.456, 0.406], np.float32)
STD = np.array([0.229, 0.224, 0.225], np.float32)


def _module(name: str):
    path = THIRD / 'torchreid-src' / ('osnet_ain.py' if 'ain' in name else 'osnet.py')
    spec = importlib.util.spec_from_file_location(f'tp_{path.stem}', path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class BodyReID:
    def __init__(self, name: str = 'osnet_ain_x1_0', device: str = 'cuda', half: bool = True):
        mod = _module(name)
        self.model = getattr(mod, name)(num_classes=1, pretrained=False, loss='softmax')
        state = torch.load(WEIGHTS[name], map_location='cpu', weights_only=True)
        state = state.get('state_dict', state)
        state = {k.removeprefix('module.'): v for k, v in state.items() if not k.startswith(('module.classifier', 'classifier'))}
        missing, unexpected = self.model.load_state_dict(state, strict=False)
        bad = [k for k in missing if not k.startswith('classifier')]
        if bad or unexpected:
            raise RuntimeError(f'OSNet weights do not fit: missing {bad[:5]}, unexpected {unexpected[:5]}')
        self.device = device
        self.half = half and device == 'cuda'
        self.model = self.model.to(device).eval()
        if self.half:
            self.model = self.model.half()

    @torch.inference_mode()
    def __call__(self, crops_rgb: list[np.ndarray], batch: int = 64) -> np.ndarray:
        """L2-normalised 512-d features, one per crop."""
        if not crops_rgb:
            return np.zeros((0, 512), np.float32)
        out = []
        for i in range(0, len(crops_rgb), batch):
            arr = np.stack([(cv2.resize(c, SIZE, interpolation=cv2.INTER_LINEAR).astype(np.float32) / 255 - MEAN) / STD
                            for c in crops_rgb[i:i + batch]]).transpose(0, 3, 1, 2)
            x = torch.from_numpy(np.ascontiguousarray(arr)).to(self.device)
            x = x.half() if self.half else x
            f = self.model(x).float()
            out.append(torch.nn.functional.normalize(f, dim=1).cpu().numpy())
        return np.concatenate(out)
