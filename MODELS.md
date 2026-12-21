# Models

No model weights are stored in this repository. `nvr-viewer/scripts/setup-vision.js`
(`npm run vision`) downloads them into `nvr-viewer/public/vendor/` and refuses any file whose
SHA-256 differs from the one below. `nvr-ai-service/setup.ps1` copies the three ONNX models from
there into `nvr-ai-service/models/` and checks the same hashes.

| File (under `nvr-viewer/public/vendor/`) | Source | Licence | SHA-256 |
| --- | --- | --- | --- |
| `dfine/dfine_s_obj365.onnx` | [onnx-community/dfine_s_obj365-ONNX](https://huggingface.co/onnx-community/dfine_s_obj365-ONNX) at revision `a61e4cdfe4f9d3188a305d91e37dbf38688ffbb8`, `onnx/model.onnx` (export of D-FINE-S, [Peterande/D-FINE](https://github.com/Peterande/D-FINE), weights `ustc-community/dfine-small-obj365`) | Apache-2.0 (code and weights). **Trained on Objects365: the dataset's terms are unverified.** Check them before any use beyond testing | `372feaa33ac6ba67d7df8589628f6abc395b3c6981c4edc70dfcfe2949751120` |
| `dfine/dfine_s_obj365.config.json` | Same repository and revision, `config.json` (class names) | Apache-2.0 | `95c10332980a8f078418f142d32aed89149cd4c46e7951f0d7b8bad38ee96689` |
| `faces/face_detection_yunet_2023mar.onnx` | [opencv/face_detection_yunet](https://huggingface.co/opencv/face_detection_yunet), from the [OpenCV Zoo](https://github.com/opencv/opencv_zoo) | MIT, (c) 2020 Shiqi Yu | `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4` |
| `faces/face_recognition_sface_2021dec.onnx` | [opencv/face_recognition_sface](https://huggingface.co/opencv/face_recognition_sface), from the OpenCV Zoo | Apache-2.0 | `0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79` |
| `vision/models/efficientdet_lite0.tflite` | [MediaPipe object detector](https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/int8/1/efficientdet_lite0.tflite), int8 | Apache-2.0 | `0720bf247bd76e6594ea28fa9c6f7c5242be774818997dbbeffc4da460c723bb` |
| `vision/models/efficientdet_lite2.tflite` | [MediaPipe object detector](https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite2/float32/1/efficientdet_lite2.tflite), float32 | Apache-2.0 | `ad2abbf2b4e10585e15176fd7b5ef03c28dda959ae26fc142549fdd1814db91d` |

Runtimes copied from npm packages by the same script (not stored here): ONNX Runtime Web
(`onnxruntime-web`, MIT) and MediaPipe Tasks Vision (`@mediapipe/tasks-vision`, Apache-2.0).

TensorRT engines and timing caches (`nvr-ai-service/cache/`) are built on the machine that runs the
service and are specific to its GPU and driver; they are not stored either.
