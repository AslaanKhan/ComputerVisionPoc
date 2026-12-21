# Ideas to pick up: timeline previews, lower latency, premium NVR features

Written 2026-12-21. Nothing here has been started. AI features are out of scope (see model-eval.md and nvr-motion-lab notes).

## 1. Preview pictures when hovering the recordings timeline

**The constraint:** neither recorder can hand us "a picture at time T" cheaply.
- Over ISUP, Hikvision playback is real time only, with no fast seek. A preview means starting a playback session, which takes about 2–4 s to the first picture.
- CP Plus playback commands haven't been observed from a real client yet.

| Way | How | Covers | Cost |
|---|---|---|---|
| **A. Remember what was watched** | While a recording plays, keep a small frame every N seconds in the browser or server cache | Only stretches someone already played | Free |
| **B. Our own picture ledger (recommended)** | The VM takes a small picture of every camera on a schedule: from running live streams when available, otherwise the sub stream's snapshot. Stored as 320 px JPEGs of about 15 KB | Every time after we start doing it | Hikvision snapshots take about 5.6 s each, so a pass over 21 cameras takes about 2 min. That means 1 picture per camera every 2–3 min: about 150 MB/day, about 1 GB for 7 days. Small, steady load on the recorders' upload |
| **C. The recorder's own picture capture** | Turn on Hikvision's "continuous picture capture" (and Dahua's snapshot schedule), then search pictures by time (ISAPI ContentMgmt picture tracks) | The past too, once on | **A recorder setting change, which needs approval.** Uses the recorder's disk. The CP Plus command must be observed first |
| D. Preview on demand | Hover and hold for about 1 s, then start a short playback and grab the first frame | Any time | Slow (2–4 s) and loads the recorder. Fallback only |

**Plan:** B first, then A as a free extra, then C for Hikvision if approved, with D as the fallback. The UI: a thumbnail strip along the timeline, a hover card with picture and time, and a "nearest picture" note when the exact time has none.

## 2. Latency from recorder to screen

**Today's path:**
- Hikvision: ISUP (PS packets) → our gateway → HTTP → go2rtc's ffmpeg (remux, `video=copy`) → MSE over WebSocket → the browser's MSE buffer.
- CP Plus: private protocol → our app → ffmpeg `-f dhav` → go2rtc → MSE.

**Where the time goes, and fixes, cheapest first:**
1. **Measure first.** Glass-to-glass: compare the camera's on-screen clock with the browser clock, and log time-to-first-frame per stream. Without numbers we're guessing.
2. **Start time (time to the first picture):**
   - **Keyframe interval:** the player must wait for one. Hikvision often defaults to an I-frame every 2–4 s; setting it to 1 s (I-frame interval = fps) halves start time. **This is a camera setting change, so it needs approval.**
   - **Keep sub streams warm** for the Home and grid views, and cache the last GOP in go2rtc, so tiles start at once.
   - **ffmpeg probing:** `-fflags nobuffer -flags low_delay -probesize 32k -analyzeduration 0`. Saves about 0.5–1 s per start.
   - **Skip ffmpeg altogether for Hikvision:** have the gateway hand go2rtc a stream it parses natively. Less delay and less CPU.
3. **Steady-state delay:**
   - **WebRTC instead of MSE:** about 0.2–0.5 s instead of about 1–3 s.
     - go2rtc already supports it.
     - H.265 over WebRTC works in current Chrome/Edge/Brave with hardware decoding, and in Safari; others fall back to MSE automatically.
     - Needs port 8555 tcp+udp open on the VM, and go2rtc told the public IP.
   - **Player catch-up:** if the buffer drifts behind the live edge, play at 1.05× or jump to the edge, so long-running tiles don't fall seconds behind.
4. **Smoothness:**
   - Grids use the sub stream; full only when enlarged (also in plan-users-streams-hikvision.md).
   - Show "weak connection" per tile from measured fps and bitrate.
   - Reconnect without a black flash, keeping the last frame.
5. **Network:** the VM is in Mumbai and the recorders are in India, so the route is short. The real limit is each office's upload: about 1 Mbit/s per full stream, less for sub.

## 3. Premium features (non-AI)

### Live
- Video-wall tours: cycle cameras or views on a timer.
- Pop-out camera windows and multi-monitor walls; kiosk / full-screen wall mode.
- **Instant replay on a tile:** the last 30–60 s, without opening Recordings.
- PTZ joystick, presets and patrols (Hikvision cameras report no PTZ today).
- Two-way talk.
- Fisheye dewarp.
- Picture-in-picture.
- Per-tile health: fps, bitrate, "weak connection".
- Snapshot with a burned-in time and camera name.
- Low-latency mode switch (WebRTC).

### Recordings
- Timeline previews (section 1).
- **Synchronized multi-camera playback** on one timeline.
- Speeds of 1/8 to 16×, and frame stepping.
- **Event markers on the timeline:** motion, line crossing, video loss, from the recorder's own events.
- **A calendar showing which days and hours have recordings**, with gaps highlighted.
- Bookmarks with notes, shareable.
- **Evidence export:**
  - an MP4 with a watermark;
  - a SHA-256 hash and an export certificate (who exported what and when), for police or insurance.
- **The recorder's own motion search in a drawn area** (Hikvision smart search).
- A download queue.

### Alerts and events
- A notification center for recorder events: motion, line crossing, tampering, video loss, disk error, camera offline.
- **Push notifications:** browser push / installable phone app, email, WhatsApp or Telegram, with schedules and quiet hours.
- Acknowledge or assign workflow; an event history with a picture.

### Health and reliability
- **"Is it actually recording?" check per camera**, with an alert when a camera stops recording.
- Disk health and **days of recording kept**, plus an estimate of when the disk fills.
- Uptime history, bandwidth graphs, firmware and time-drift checks.
- A daily or weekly health email.

### Management
- User management and roles (planned in plan-users-streams-hikvision.md); 2FA, and SSO later.
- Share links with expiry (guest access to chosen cameras for N hours).
- A floor plan / map with live camera icons (we have the camera map already).
- Sites, tags and groups; bulk settings; backup and restore of recorder settings.
- **An installable phone app (PWA):** home screen icon, push, phone-friendly layouts.
- Custom domain and white-label branding; API keys and webhooks.

### Suggested order (value per effort)
1. Low-latency and quick-start work (section 2), plus sub streams in grids. About 2–3 sessions.
2. Timeline previews, way B. About 2 sessions.
3. Event markers, plus a notification center with push. About 3–4 sessions; needs event subscription (Hikvision ISAPI alertStream over ISUP; CP Plus events must be observed).
4. Recording health ("is it recording?", days kept, disk). About 2 sessions.
5. Synchronized multi-camera playback, plus evidence export. About 3 sessions.
6. PWA phone app. About 2 sessions.
7. User management (already planned). About 4–5 sessions.
