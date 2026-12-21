#!/usr/bin/env bash
# Every candidate over every evaluation frame on ONNX Runtime CUDA (fp32, TF32 off): the accuracy runs.
# Usage (Git Bash, from this folder): ./run_candidates.sh [cuda|trt16|trt32]
set -u
P=${1:-cuda}
PY=../.venv/Scripts/python.exe
run() { $PY run_onnx.py "$1" --size "$2" --provider "$P" 2>&1 | grep -E "wrote|Error|error" ; }
run dfine-s-obj365 320; run dfine-s-obj365 640; run dfine-s-obj365 960
for m in dfine-n-coco dfine-s-coco dfine-m-coco dfine-s-obj2coco dfine-m-obj2coco; do run $m 640; run $m 960; done
for m in yolo11n yolo11s yolo11m yolo26n yolo26s yolo26m; do run $m 640; run $m 960; done
for m in yolo11n yolo11s yolo26n yolo26s; do run $m 1280; done
run dfine-s-obj2coco 1280; run dfine-m-obj2coco 1280
for m in rfdetr-n-384 rfdetr-n-640 rfdetr-n-960 rfdetr-s-512 rfdetr-s-640 rfdetr-s-960 rfdetr-m-576 rfdetr-m-640 rfdetr-m-960; do
  run $m "${m##*-}"
done
run yolox-nano 416; run yolox-tiny 416; run yolox-s 640
run rtmdet-nano-person 320; run rtmdet-m-person 640
run deimv2-n 640; run deimv2-s-dinov3 640
