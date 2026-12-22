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

## 4. Production-level roadmap (status as of 2026-12-21, night)

What competitors offer (Hik-Connect / iVMS-4200, DMSS / SmartPSS, Milestone XProtect, Verkada, Eagle Eye, Spot AI, Rhombus, Frigate, Blue Iris), checked against what we have.

Status: ✅ built and working on the VM · 🟢 built on the dev PC, not deployed yet · 🔶 partly built · ❌ missing.

### 4.1 Video (live and recordings)
| Feature | Status |
|---|---|
| Live grid, layouts, saved views, full screen, digital zoom, snapshot | ✅ both brands |
| Faster live start, sub streams in grid tiles, live start-time stats | 🟢 |
| Hikvision recordings: search, timeline, play, seek, export, clip from live | ✅ |
| CP Plus recordings: search, play, ⅛–8×, download | 🔶 building now (from the KVMS capture) |
| Timeline hover previews | 🟢 (off until switched on) |
| Synchronised playback of 2–4 cameras, save-and-play at any speed | 🟢 Hikvision |
| Events list on the recordings page (both brands) | 🟢 |
| Event markers drawn on the timeline | ❌ |
| Recording calendar with gaps highlighted | 🔶 (CP Plus month calendar observed; UI missing) |
| Bookmarks with notes; shareable | ❌ |
| Evidence export with watermark, SHA-256 and an export certificate | ❌ |
| Instant replay on a live tile (last 30–60 s) | 🟢 kept in the browser (≤ 24 MB a tile), recorder playback when short |
| Video-wall tours, pop-out windows, multi-monitor | 🟢 tours with kiosk link; pop-outs with remembered places |
| WebRTC low-latency mode | ❌ |
| Fisheye dewarp, picture-in-picture | ❌ |
| PTZ (presets, patrols) | ⛔ no PTZ cameras on either recorder today |
| Two-way talk | 🟢 Hikvision gateway (off); ⛔ the CP Plus refused it |
| Sound | ✅ Hikvision cams 25–27; 🟢 CP Plus |

### 4.2 Alerts, health and settings
| Feature | Status |
|---|---|
| Hikvision live alerts (gateway) | 🟢 off; an admin switches it on per recorder in the app (it changes the recorder's notify setting, with a backup) |
| Notification centre, browser push, email / WhatsApp / Telegram, quiet hours | 🔶 browser part being built; the other channels are missing |
| Acknowledge / assign alerts, with a picture | ❌ |
| "Is it recording?" per camera, disk health, days kept, fill-up estimate | 🟢 Hikvision reads; ❌ alerting on it |
| CP Plus settings and health (read-only) | 🔶 building now |
| Changing settings from the app (both brands) | 🔶 Hikvision writes built but untested; CP Plus needs each save observed |
| Daily or weekly health email, uptime and bandwidth graphs | ❌ |

### 4.3 Product and platform (what makes it production-level)
| Need | Status |
|---|---|
| Users, roles and per-camera permissions | ❌ planned (plan-users-streams-hikvision.md) |
| 2FA, SSO (Google / Microsoft), password policy, lockout | ❌ |
| Audit log (who watched or exported what, and when) | ❌ |
| Share links with expiry (guest access) | ❌ |
| One stream from each camera shared by all viewers (fan-out) | 🔶 live is shared per camera; the full plan is parked |
| Real domain with Let's Encrypt HTTPS | ❌ waiting for the DNS name (one `.env` change) |
| Phone app (PWA) with push and phone layouts | ❌ |
| Multi-site, tags and groups; bulk settings; settings backup and restore | ❌ |
| Floor plan or map with live camera icons | 🔶 camera map exists |
| Backups of our own data (config, findings), and a restore test | ❌ |
| Monitoring of our own stack (uptime checks, error alerts, logs) | ❌ |
| CI: tests on every push, image build, staged rollout with rollback | ❌ (tests exist: 1,049 app + gateway + AI service) |
| Security: pen test, dependency scanning, rate limits, secrets rotation | 🔶 review fixes done; no outside pen test |
| Load test: many viewers and cameras at once | ❌ |
| White-label branding, custom domain per customer, API keys and webhooks | ❌ |
| Multi-language, accessibility | ❌ |
| User guide and admin docs | 🔶 READMEs only |

### 4.4 Extras competitors mostly don't have
- One app for **both Hikvision and CP Plus (Dahua)** recorders, including over the internet without port forwarding (ISUP and Auto Connect). The vendor apps each cover only their own brand.
- **Timeline previews from our own picture ledger,** which works even when the recorder can't produce them.
- **Synchronised multi-camera playback at any speed** from saved clips.
- **Self-hosted and private:** no vendor cloud needed.

**AI is internal only (user's decision, 2026-12-21).** AI features (people counting, faces and sightings, tracing across cameras, search by person or clothing, natural-language search, summaries) are kept out of every customer-facing offer, page and document for now. Results so far: `investigation/lab-report-card.md` and `investigation/trace-sim/REPORT.md`.

### 4.4a Status update (2026-12-22)
- CP Plus recordings (search, play, ⅛–8×, pause, download): 🟢 built, needs the first real-recorder playback test.
- CP Plus read-only health and settings: 🟢.
- Recording calendar, both brands: 🟢 built (month view; CP Plus over Auto Connect still to be checked on the real recorder).
- Changing settings from the app, with backup, read-back and undo: 🟢 both brands; CP Plus writes stay off until `NVR_APP_CPPLUS_WRITES=1`. First real write needs approval.
- Hikvision live alerts (opt-in) and two-way talk: 🟢 app side; gateway side pending deploy (§11 of vm-footprint.md).
- Export loop on long ISUP exports: 🟢 fixed (0bcdcab), not deployed. The VM build still loops (seen on Service area and Accounts).
- Deferred by the user: users and roles, domain and HTTPS, phone app.

### 4.5 Suggested order to reach "production"
1. Deploy everything built today to the VM, after the CP Plus playback test approval. About 1 session.
2. Users, roles, audit log and 2FA. About 4–5 sessions. **Required before anyone outside the team uses it.**
3. A DNS name with HTTPS; backups; monitoring; CI with rollback. About 2–3 sessions.
4. PWA phone app with push; alert channels (email / WhatsApp / Telegram). About 3 sessions.
5. Evidence export, bookmarks, event markers on the timeline, the recording calendar. About 3 sessions.
6. Settings changes from the app, one setting at a time with backup (Hikvision first; for CP Plus each save is observed first). About 3–4 sessions.
7. Wall tours and pop-outs, instant replay, WebRTC low-latency mode. About 3 sessions.
8. Load test, security review or pen test, user guide. About 2–3 sessions.
