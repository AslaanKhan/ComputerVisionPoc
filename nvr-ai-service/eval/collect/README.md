# Footage collection for the person-detector set

Scripts only. Everything they write (clips, frames, state, logs) goes to
`nvr-lab-testset\collect\` on this PC, never into the repository and never onto the VM.
They reach the NVR app on the AWS VM through their own SSH port-forward (`vm.py`), use only the
app's own API, and change nothing on the VM or the recorders.

Run from this folder with the eval venv (`..\.venv\Scripts\python.exe`):

| Script | What it does | Stop it |
|---|---|---|
| `playback_collect.py` | Hikvision recordings: 10 s exports at 8 moments a day (one per 3 h) per online camera, every day the recorder keeps; 3 frames each. 2 playbacks at once; each MP4 is deleted from the VM after download. Resumable. | `python playback_collect.py --stop` (finishes the clips in flight) |
| `live_collect.py` | CP Plus has no recordings playback in the app yet, so: one full-resolution still per camera every 10 min for 7 days, from now. Resumable (keeps the same end time). **Stopped on 2026-12-21 after 6 stills: the user says the CP Plus cameras are a fixed dummy set-up, so this data is not needed.** | `python live_collect.py --stop` (exits within seconds) |
| `build_index.py` | Builds `nvr-lab-testset\collect\frames\frames.json` (sample_frames.py layout, distinct frames only) and `dups.json`. CP Plus stills are left out unless `--include-cpplus`. Re-run any time. | - |

If a collector must be killed instead: its PID is in `nvr-lab-testset\collect\state\<name>.pid`;
`taskkill /PID <pid> /T /F` (the `/T` also ends its ssh tunnel). A killed playback run leaves its
in-flight exports listed in `state\playback-inflight.json`; the next run deletes them from the VM
first (or delete them in the app's Saved videos list).

For more Hikvision days later (the recorder keeps about 13 days), re-run with
`--first-day <day> --replan`: finished jobs are kept and skipped.
