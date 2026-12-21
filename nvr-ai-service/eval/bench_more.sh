#!/usr/bin/env bash
# Follow-up timings after bench_all.sh:
#  - D-FINE family in fp32 only (fp16 already shown broken for D-FINE: boxes move, AP collapses);
#  - RF-DETR N at 960; RF-DETR N 640 with GridSample left in TensorRT (to show the parity problem);
#  - YOLO26 at 960 with a 16:9 letterboxed input (960 x 544), as Ultralytics predicts.
set -u
PY=../.venv/Scripts/python.exe
NAMES=results/parity-frames.json
p() { $PY run_onnx.py "$@" 2>&1 | grep -E "wrote|mean_ms|rror"; }
for ms in dfine-m-obj2coco:640 dfine-m-obj2coco:960 dfine-s-coco:640 dfine-m-coco:640; do
  m=${ms%%:*}; s=${ms##*:}
  echo "== $m $s fp32 only"
  p "$m" --size "$s" --provider cpu --names $NAMES --tag=-parity
  p "$m" --size "$s" --provider trt32 --names $NAMES --tag=-parity
  p "$m" --size "$s" --provider trt32 --bench 300
done
for ms in rtmdet-m-person:640 yolox-s:640 rfdetr-n-960:960; do
  m=${ms%%:*}; s=${ms##*:}
  echo "== $m $s"
  p "$m" --size "$s" --provider cpu --names $NAMES --tag=-parity
  p "$m" --size "$s" --provider trt32 --names $NAMES --tag=-parity
  p "$m" --size "$s" --provider trt16
  p "$m" --size "$s" --provider trt32 --bench 300
  p "$m" --size "$s" --provider trt16 --bench 300
done
echo "== rfdetr-n-640 all in TensorRT"
p rfdetr-n-640 --size 640 --provider trt32 --names $NAMES --tag=-parity --all-trt
p rfdetr-n-640 --size 640 --provider trt32 --bench 300 --all-trt
for m in yolo26s yolo26m; do
  echo "== $m 960x544"
  p $m --size 960 --provider trt32 --bench 300 --rect
  p $m --size 960 --provider trt16 --bench 300 --rect
done
