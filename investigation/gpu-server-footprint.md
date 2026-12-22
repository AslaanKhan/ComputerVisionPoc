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
| 2026-12-21 15:34 | Image `pytorch/pytorch:2.8.0-cuda12.8-cudnn9-runtime` was no longer on the server (gone between 14:21 and 15:33, not removed by us per this ledger); a `docker run` check by the dataset agent re-pulled it (7.69 GB, digest sha256:417bd75d…). Check container `--rm`, label `nvr-poc=1` | `docker rmi pytorch/pytorch:2.8.0-cuda12.8-cudnn9-runtime` |
| 2026-12-21 15:42 | Folders `/tmp/nvr-train/scripts` (staging scripts from `nvr-ai-service/eval/public-data/`) and `/tmp/nvr-train/public-data/{raw,logs,<dataset>}` (public person datasets, downloaded on the server) | `rm -rf /tmp/nvr-train/scripts /tmp/nvr-train/public-data` |
| 2026-12-21 15:42 | Data containers `nvr-data-prep-<step>` (pytorch image, `--rm`, `--cpus 8 --memory 6g`, no GPU, label `nvr-poc=1`, only `/tmp/nvr-train` mounted, run as uid 1000 so all files are ours); one per dataset, remove themselves on exit | `docker ps -a --filter label=nvr-poc=1` then `docker rm -f <name>` |
| 2026-12-21 ~16:50 | **Clean-up (GPU work on hold, user's decision).** Found: no containers with label `nvr-poc=1` or named `nvr-*`; pytorch image already gone again (not removed by us); no processes of ours. Removed `/tmp/nvr-train` (15 GB: scripts + partly staged public datasets; all files owned by `administrator`) | — |

## Status: clean (verified 2026-12-21 ~16:50 UTC)

- `/tmp/nvr-train`: does not exist.
- `docker ps -a --filter label=nvr-poc=1`: empty. `docker images -a | grep pytorch`: empty. `docker volume ls --filter label=nvr-poc=1`: empty.
- No processes of ours; all GPU compute processes on the card belong to the other teams.
- Not changed by us at any time: users, sudo, Docker config, the other teams' containers, `~/.ssh/authorized_keys` (key auth was already set up).

GPU-server work is on hold: it is only reachable on the MoreYeahs Wi-Fi and not at night. Training runs on this PC instead.
