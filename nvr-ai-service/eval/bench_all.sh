#!/usr/bin/env bash
# TensorRT fp32 and fp16 for each candidate shape, the way nvr-ai-service runs D-FINE (one session per shape,
# TF32 off, GridSample kept on CUDA for transformer detectors):
#   1. parity frames on the processor (reference) and on TensorRT fp32;
#   2. every frame on TensorRT fp16 (accuracy in fp16; parity against the processor on the same 30 frames);
#   3. timing of the bare model run (results/bench.jsonl), fp32 then fp16.
# Run when the GPU is otherwise idle. Usage: ./bench_all.sh [model:size ...]
set -u
PY=../.venv/Scripts/python.exe
NAMES=results/parity-frames.json
DEFAULT="dfine-s-obj365:320 dfine-s-obj365:640 dfine-n-coco:640 dfine-s-coco:640 dfine-m-coco:640
 dfine-s-obj2coco:640 dfine-s-obj2coco:960 dfine-m-obj2coco:640 dfine-m-obj2coco:960
 yolo11n:640 yolo11s:640 yolo11m:640 yolo11n:960 yolo11s:960 yolo26n:640 yolo26s:640 yolo26m:640 yolo26n:960 yolo26s:960
 rfdetr-n-384:384 rfdetr-s-512:512 rfdetr-m-576:576 rfdetr-n-640:640 rfdetr-s-640:640 rfdetr-m-640:640
 yolox-nano:416 yolox-tiny:416 yolox-s:640 rtmdet-nano-person:320 rtmdet-m-person:640 deimv2-n:640 deimv2-s-dinov3:640"
for ms in ${@:-$DEFAULT}; do
  m=${ms%%:*}; s=${ms##*:}
  echo "== $m $s $(nvidia-smi --query-gpu=memory.used,utilization.gpu --format=csv,noheader)"
  $PY run_onnx.py "$m" --size "$s" --provider cpu --names $NAMES --tag=-parity 2>&1 | grep -E "wrote|rror"
  $PY run_onnx.py "$m" --size "$s" --provider trt32 --names $NAMES --tag=-parity 2>&1 | grep -E "wrote|rror"
  $PY run_onnx.py "$m" --size "$s" --provider trt16 2>&1 | grep -E "wrote|rror"
  $PY run_onnx.py "$m" --size "$s" --provider trt32 --bench 300 2>&1 | grep -E "mean_ms|rror"
  $PY run_onnx.py "$m" --size "$s" --provider trt16 --bench 300 2>&1 | grep -E "mean_ms|rror"
done
