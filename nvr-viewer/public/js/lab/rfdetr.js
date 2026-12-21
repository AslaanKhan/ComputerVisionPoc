// RF-DETR Nano, the lab's default object detector: getting a picture in and kind names out.
// RF-DETR (Roboflow, 2025, Apache-2.0) is a detection transformer like D-FINE: it answers a square picture
// with 300 guesses, each a box (centre and size in 0..1) and a score for each of COCO's kinds. Against our
// own cameras' frames it found 75 % of people at 640 × 640, against 60 % for D-FINE S at the same size
// (investigation/model-eval.md). It knows COCO's 80 kinds (people, chairs, laptops, phones, bags…), not
// D-FINE's 366. Its outputs decode with dfine.js decode() / decodeBest(); only the input and the kind names
// differ. Plain functions, so they can be tested without a browser or a graphics card.

/** The sizes there is a model file for (the position encodings are made for one size). */
export const SIZES = Object.freeze([640, 960]);
export const DEFAULT_SIZE = 640;
export const OUTPUTS = Object.freeze({ boxes: 'dets', logits: 'labels' });

const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

/**
 * The model's input from RGBA pixels: three planes (red, green, blue), each value / 255, then ImageNet's
 * mean taken away and divided by its spread (as the model was trained). The service does the same.
 * @param {Uint8ClampedArray} rgba size × size pixels
 * @param {Float32Array} out reused between calls (a part of a batch's input, too)
 * @param {number} size
 * @returns {Float32Array}
 */
export function toInput(rgba, out, size) {
  const n = size * size;
  for (let i = 0, p = 0; i < n; i += 1, p += 4) {
    out[i] = (rgba[p] / 255 - MEAN[0]) / STD[0];
    out[n + i] = (rgba[p + 1] / 255 - MEAN[1]) / STD[1];
    out[2 * n + i] = (rgba[p + 2] / 255 - MEAN[2]) / STD[2];
  }
  return out;
}

/** COCO's kinds by category id, as RF-DETR's 91 scores are ordered; '' where COCO has no kind with that id. */
export const KIND_NAMES = Object.freeze([
  '', 'person', 'bicycle', 'car', 'motorcycle', 'airplane', 'bus', 'train', 'truck', 'boat', 'traffic light',
  'fire hydrant', '', 'stop sign', 'parking meter', 'bench', 'bird', 'cat', 'dog', 'horse', 'sheep', 'cow',
  'elephant', 'bear', 'zebra', 'giraffe', '', 'backpack', 'umbrella', '', '', 'handbag', 'tie', 'suitcase',
  'frisbee', 'skis', 'snowboard', 'sports ball', 'kite', 'baseball bat', 'baseball glove', 'skateboard',
  'surfboard', 'tennis racket', 'bottle', '', 'wine glass', 'cup', 'fork', 'knife', 'spoon', 'bowl', 'banana',
  'apple', 'sandwich', 'orange', 'broccoli', 'carrot', 'hot dog', 'pizza', 'donut', 'cake', 'chair', 'couch',
  'potted plant', 'bed', '', 'dining table', '', '', 'toilet', '', 'tv', 'laptop', 'mouse', 'remote', 'keyboard',
  'cell phone', 'microwave', 'oven', 'toaster', 'sink', 'refrigerator', '', 'book', 'clock', 'vase', 'scissors',
  'teddy bear', 'hair drier', 'toothbrush',
]);

/**
 * The size an RF-DETR look runs at: a close-up asks for less (D-FINE's quick looks use 320) and gets the
 * smallest model; a whole-picture look gets the chosen size.
 * @param {number | undefined} asked
 * @param {number} chosen 640 or 960
 */
export function sizeFor(asked, chosen) {
  if (asked === undefined) return chosen;
  return SIZES.find((s) => s >= asked) ?? chosen;
}
