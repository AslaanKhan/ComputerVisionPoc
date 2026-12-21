# GPU server footprint (GPUServerMoreyeahs, 192.168.2.240, user `administrator`)

Shared machine: other teams' live services run here. Rules agreed with the user (2026-12-21):
- everything of ours runs in Docker; GPU memory capped (12 GB for now, never above 23 GB);
- all files in one folder, `/tmp/nvr-train` (mode 700); nothing in the shared home folder;
- when done: results copied back to this PC, then container(s), image, folder removed and the removal verified;
- frames may be visible to server admins while we work (user accepted); nothing may be left behind.

Every resource we create carries the Docker label `nvr-poc=1` so it can be found and removed.

## Changes

| When (UTC) | Change | Undo |
|---|---|---|
| 2026-12-21 14:14 | Folder `/tmp/nvr-train` (700, empty) | `rm -rf /tmp/nvr-train` |
| 2026-12-21 14:19 | Pulled image `pytorch/pytorch:2.8.0-cuda12.8-cudnn9-runtime` (id b2078535036f, 7.69 GB; not on the server before) | `docker rmi pytorch/pytorch:2.8.0-cuda12.8-cudnn9-runtime` |
| 2026-12-21 14:21 | Smoke test container `nvr-train-smoke` (`--rm`, removed itself; nothing left). Result: torch 2.8.0+cu128 and rfdetr 1.13.2 work on the card (sm_120); the 12 GB cap is enforced | — |
