"""ONNX Runtime with TensorRT: finding the NVIDIA DLLs the pip wheels bring, session options, versions, GPU facts."""
from __future__ import annotations

import importlib.metadata as md
import logging
import os
import shutil
import site
import subprocess
import time
from pathlib import Path

log = logging.getLogger('nvr_ai.runtime')

_ort = None
GPU_QUERY = 'name,driver_version,memory.used,memory.total,utilization.gpu,temperature.gpu'


def _add_nvidia_dll_dirs() -> None:
    """pip's nvidia-* and tensorrt-cu13-libs wheels put DLLs under site-packages; make Windows find them."""
    for sp in site.getsitepackages():
        for root in (Path(sp) / 'nvidia', Path(sp) / 'Lib' / 'site-packages' / 'nvidia', Path(sp) / 'tensorrt_libs',
                     Path(sp) / 'Lib' / 'site-packages' / 'tensorrt_libs'):
            if not root.is_dir():
                continue
            for dirpath, _dirs, files in os.walk(root):
                if any(f.lower().endswith('.dll') for f in files):
                    os.add_dll_directory(dirpath)
                    os.environ['PATH'] = dirpath + os.pathsep + os.environ.get('PATH', '')


def ort(provider: str = 'trt'):
    """onnxruntime, imported once, with the CUDA/TensorRT DLLs findable when a GPU provider is wanted."""
    global _ort
    if _ort is None:
        if provider in ('trt', 'cuda'):
            _add_nvidia_dll_dirs()
            # True fp32: TF32 (TensorRT's and cuDNN's default on this card) moves D-FINE's weaker guesses.
            os.environ['NVIDIA_TF32_OVERRIDE'] = '0'
        import onnxruntime
        onnxruntime.set_default_logger_severity(3)  # errors only; its notes about where nodes run are not problems
        if provider in ('trt', 'cuda') and hasattr(onnxruntime, 'preload_dlls'):
            onnxruntime.preload_dlls(directory='')
        _ort = onnxruntime
    return _ort


# Measured 2026-12-21 against ONNX Runtime on the processor (tests/test_parity.py): TensorRT's GridSample
# moves D-FINE's boxes (matched IoU 0.45-0.87, with or without TF32), so those 9 nodes run on CUDA instead;
# with that and TF32 off, TensorRT matches the processor to 4 decimals and is still faster (one 320 picture
# 5.0 ms against 5.4 ms all in TensorRT). ORT's own default exclusions are kept.
# RF-DETR: its GridSample is kept on CUDA too, as in the evaluation that measured and gated its fp16 engines
# (investigation/model-eval.md section 5; with it in TensorRT fp32 was as accurate and no faster).
EXCLUDE_OPS = {'dfine': 'NonMaxSuppression,NonZero,RoiAlign,GridSample',
               'rfdetr': 'NonMaxSuppression,NonZero,RoiAlign,GridSample'}
# Change these when the engine recipe changes: engines built another way are then never loaded.
RECIPE = 'fp32-notf32-v2'
RECIPES = {'fp32': RECIPE, 'fp16': 'fp16-notf32-v1'}


def providers(kind: str, engine_dir: Path | None, timing_dir: Path | None, model: str, fp16: bool = False):
    """Execution providers for one shape (one session sees one input shape, so TensorRT builds for exactly it).
    fp32 unless asked: fp16 makes D-FINE's boxes useless, and an RF-DETR fp16 engine is used only once it has
    passed the parity gate (gate.py)."""
    cuda = ('CUDAExecutionProvider', {'arena_extend_strategy': 'kSameAsRequested', 'use_tf32': 0})
    if kind == 'cpu':
        return ['CPUExecutionProvider']
    if kind == 'cuda':
        return [cuda, 'CPUExecutionProvider']
    trt = {
        'trt_fp16_enable': bool(fp16),
        'trt_engine_cache_enable': True,
        'trt_engine_cache_path': str(engine_dir),
        'trt_timing_cache_enable': True,
        'trt_timing_cache_path': str(timing_dir),
    }
    if model in EXCLUDE_OPS:
        trt['trt_op_types_to_exclude'] = EXCLUDE_OPS[model]
    return [('TensorrtExecutionProvider', trt), cuda, 'CPUExecutionProvider']


def versions() -> dict:
    out = {}
    for pkg in ('onnxruntime-gpu', 'tensorrt-cu13-libs', 'nvidia-cuda-runtime', 'nvidia-cudnn-cu13', 'numpy', 'websockets'):
        try:
            out[pkg] = md.version(pkg)
        except md.PackageNotFoundError:
            out[pkg] = None
    return out


_gpu_cache: tuple[float, dict] = (0.0, {})


def gpu_info(max_age_s: float = 5.0) -> dict:
    """What nvidia-smi says about the card (cached a few seconds); {} when it cannot be asked."""
    global _gpu_cache
    at, info = _gpu_cache
    if time.monotonic() - at < max_age_s:
        return info
    exe = shutil.which('nvidia-smi')
    info = {}
    if exe:
        try:
            line = subprocess.run([exe, f'--query-gpu={GPU_QUERY}', '--format=csv,noheader,nounits'],
                                  capture_output=True, text=True, timeout=3, check=True,
                                  creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0)).stdout.splitlines()[0]
            name, driver, used, total, util, temp = [p.strip() for p in line.split(',')]
            info = {'name': name, 'driver': driver, 'memoryUsedMiB': int(used), 'memoryTotalMiB': int(total),
                    'utilizationPct': int(util), 'temperatureC': int(temp)}
        except (OSError, subprocess.SubprocessError, ValueError, IndexError) as err:
            log.warning('nvidia-smi failed: %s', err)
    _gpu_cache = (time.monotonic(), info)
    return info


def dir_size(path: Path) -> int:
    return sum(f.stat().st_size for f in path.rglob('*') if f.is_file()) if path.is_dir() else 0
