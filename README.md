# Computer Vision PoC: NVR platform

A self-hosted platform that connects to CCTV recorders (NVRs) directly, shows their cameras in the
browser, and runs object and face detection on the video. It works with recorders on the same
network and with recorders at other sites that dial in to the server.

## Folders

| Folder | What it is | Docs |
| --- | --- | --- |
| [`nvr-viewer/`](nvr-viewer/) | Node.js web app: recorder wall, recordings, CP Plus / Dahua and Hikvision drivers, CP Plus Auto Connect, and the browser Motion lab | [README](nvr-viewer/README.md), [docs/](nvr-viewer/docs/README.md) |
| [`isup-gateway/`](isup-gateway/) | C++ service for Hikvision recorders that dial in over ISUP 5.0 (control, pictures, live video, playback). Runs in Docker | [README](isup-gateway/README.md) |
| [`nvr-ai-service/`](nvr-ai-service/) | Python TensorRT service that runs the lab's detection models on the GPU | [PROTOCOL](nvr-ai-service/PROTOCOL.md) |
| [`deploy/nvr-platform/`](deploy/nvr-platform/) | Docker Compose stack for the VM: nvr-viewer, the ISUP gateway and Caddy | comments in `compose.yaml` |
| [`investigation/`](investigation/) | Protocol research: notes, probes and lab scripts for CP Plus Auto Connect and Hikvision ISUP | [findings](investigation/findings.md), [report](investigation/report.md) |

Model weights are not in this repository. Where each one comes from, its licence and its SHA-256
are listed in [MODELS.md](MODELS.md).

## What is not in this repository

- **Vendor SDKs.** The Hikvision ISUP SDK (`isup-gateway/sdk/`) and the Dahua NetSDK are proprietary.
  Get the ISUP SDK with `sh isup-gateway/scripts/fetch-sdk.sh` (see the gateway README).
- **Model weights and runtimes.** `npm run vision` in `nvr-viewer/` downloads them and checks their
  SHA-256s; `nvr-ai-service/setup.ps1` copies them from there.
- **Secrets and settings.** Copy the `*.example` files (`isup-gateway/gateway.env.example`,
  `nvr-viewer/deploy/isup.env.example`, `deploy/nvr-platform/env.example`) and fill them in.
  Never commit the real files.
- **Recorded video, captures, run logs and pictures of people.**
- **go2rtc.** `npm run setup` in `nvr-viewer/` downloads it.

## Running the tests

```bash
# nvr-viewer (Node 20+)
cd nvr-viewer
npm install
npm test

# nvr-ai-service (Windows, Python 3.13; GPU tests need an NVIDIA card)
cd nvr-ai-service
./setup.ps1
.venv/Scripts/python -m pytest -m "not gpu"

# isup-gateway: needs the SDK first; see "Tests" in isup-gateway/README.md
```

Line endings are kept exactly as they are on disk (`.gitattributes` has `* -text`); some tests and
fixtures depend on them.
