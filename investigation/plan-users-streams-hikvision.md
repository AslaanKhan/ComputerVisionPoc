# Plan to pick up later: user management, shared streams, Hikvision on this PC

Written 2026-12-21. Nothing in this file has been started. Related: [parity-plan.md](parity-plan.md) (pro-app feature parity for both recorders) and [video-options.md](video-options.md) (CP Plus video over Auto Connect).

---

## 1. User management

### Today
- test8: one shared site password (Apache Basic Auth in front of the app).
- "Admin mode" (`public/js/admin.js`) is a per-browser switch stored in localStorage. Anyone can turn it on, and it hides technical tools but protects nothing.
- The server has no idea who is asking, so it can't refuse anything per person.

### Goal (what iVMS-4200 / KVMS offer)
Each person has their own login. An admin decides who can see which recorder or camera, and what they may do there.

### Design
| Part | Plan |
|---|---|
| Accounts | `users` store in `/data` (same place as `views.json`), or a table in a small SQLite DB. Fields: id, username, display name, password hash, role, grants, disabled, createdAt, lastLoginAt. |
| Passwords | `node:crypto` scrypt with a per-user salt; minimum length; never logged. |
| Login | `POST /api/login`. Server-side session ID in an HttpOnly, Secure, SameSite=Strict cookie. Idle timeout (e.g. 12 h), plus "sign out everywhere". |
| Brute force | Per-user and per-IP rate limit; lock for some minutes after repeated failures, as the recorders do. |
| CSRF | SameSite cookie plus an Origin/Host check on every state-changing request (the lab routes already do this). |
| Roles | **Admin**: everything, including users. **Operator**: live, recordings, clips, PTZ, sound; no settings or users. **Viewer**: live and recordings only. Roles are presets; each person's rights can be adjusted. |
| Grants | Per recorder, and optionally per camera: `live`, `playback`, `export` (download clips), `ptz`, `audio`, `settings`, `lab`, `users`. |
| Enforcement | A server middleware checks every `/api` route, the media WebSocket proxy (`src/web/media-proxy.js`: check the camera inside `src=`), snapshots, recordings, clip downloads and `/lab-*`. The UI hides what you can't use, but the server is what refuses. |
| Activity log | Who logged in, watched, replayed, downloaded or changed what, and when. Kept with a size or age limit. |
| First run | With no users, the app asks for the first admin account (only from localhost, or with a one-time setup token printed in the server log). |
| Replace "Admin mode" | The technical tools follow the Admin role instead of the browser switch. |
| test8 | Keep Apache Basic Auth in front at first, then remove it once app logins are proven. |

### Steps (TDD, each with tests)
1. User store, password hashing, login/logout, sessions, rate limit, lockout.
2. Rights model (roles and grants) and the server middleware on all routes and the media proxy.
3. UI: sign-in page; Settings → Users (add, edit, disable, reset password, rights per recorder and camera); hide controls the person can't use.
4. Activity log, plus a page to view it (admin only).
5. Security review (auth, sessions, CSRF, enumeration), then a deploy with the usual approval.

Estimate: about 4–5 work sessions.

---

## 2. Many people watching: load on our server, not on the recorder

### Already true
- **Live video:** each camera stream is one go2rtc stream named `nvr_<id>_<streamId>`. go2rtc pulls it **once** from the recorder and copies it to every viewer. 20 people on one camera = 1 stream from the recorder.
- **CP Plus:** the live hub (`src/cpplus/live-hub.js`) also keeps one stream per camera, with a cap of 2 per recorder. The cap counts cameras, not viewers.

### Gaps and fixes
| Gap | Today | Fix |
|---|---|---|
| Still pictures (Hikvision) | `GET /api/nvrs/:id/snapshot/:streamId` asks the recorder **every time** (4–12 s over ISUP), with no sharing. 10 people on the home page = 10 requests. | (a) If the camera's stream is already running, take the picture from it (go2rtc `/api/frame.jpeg?src=`). (b) Otherwise one shared picture per camera, reused for a few seconds, and requests for the same camera arriving together are merged into one. (c) Optionally refresh tiles in the background on the server, at a set rate per recorder. |
| Full vs small stream | One person on full and one on small = 2 streams from the recorder. | Grids always use the small stream; full only when a camera is enlarged, as most pro apps do. |
| Recordings | Each person replaying opens their own playback from the recorder, since they watch different times. | Share a playback session when the camera and time match; cap playbacks per recorder with a clear "busy" message. Downloaded clips (parity step 0.4) can be replayed from our server without the recorder. |
| Server upload | Each viewer costs the server about 1–2 Mbit/s on full quality. | Check test8's bandwidth. Show "small stream" by default to remote viewers; optionally limit viewers per camera. |

Steps: shared pictures first (biggest win, about 1 session), then small-by-default in grids (about 0.5 session), then shared playback with caps (about 1 session).

---

## 3. Pointing the Hikvision at this PC instead of test8

The user is fine with test8 going without the Hikvision for this.

### What it needs
1. **A way in from the internet** (the recorder is at another office, public IP 103.15.67.130).
2. **This PC on and awake**, at a fixed address (Wi-Fi DHCP today; reserve the address in the router).
3. **The ISUP gateway running here in Docker** (built here before: `isup-gateway:playback-local`), with its keys in a local env file and never in logs or images.

### The internet way in: two options
- **A. Port-forward on this office's router** for 7660 and 7661, plus 7662 for recordings.
  - Probably **not possible**. On 2026-12-21 the line's outside address was 106.219.87.72, while the first hop after the router was 61.246.140.1, which suggests the provider shares addresses (carrier NAT).
  - To confirm: the router's status page (192.168.1.1) → WAN IP. If it equals the outside address, a port-forward works.
- **B. Leave the recorder pointing at test8, and forward test8's ports to this PC** over the SSH link we already use.
  - **The recorder needs no setting change.**
  - Stop the gateway container on test8, then open a reverse tunnel so test8's 7660/7661/7662 lead to this PC.
  - **Problem found 2026-12-21:** test8 publishes **7660/udp** as well as TCP (test8-footprint.md), so ISUP uses UDP too and a plain SSH tunnel is not enough. It would need a UDP-capable tunnel (e.g. WireGuard, or socat over the SSH link). Or move to the new VM instead.
  - It is a change on test8, so it needs the exact commands approved, plus a rollback: restart the test8 gateway.
  - Also check: the gateway tells the recorder which address to send video to. That must stay test8's address.

### Steps
1. Confirm the router's WAN IP, and confirm the ISUP ports are TCP only.
2. Run the gateway locally in Docker; point the local app at it.
3. Choose option A or B; approval for the router change, or for the test8 commands.
4. Test live video, recordings playback (port 7662) and still pictures from here.
5. Rollback documented and tested: test8's gateway back on.

---

## 4. Open items carried over (CP Plus Auto Connect, 2026-12-21)

- **Encrypted video link: proven on the real recorder on 2026-12-21** (video-options.md §10.4). It is being built into `media.js`, encrypted by default, with the flag `NVR_APP_CPPLUS_SUBLINK_TLS=0` as the plaintext fallback.
- **Certificate pinning (`tlsPin`):** the certificate (SHA-256 89:19:8F…4B:29) dates from 2026-12-10, before today's reboot, so it probably survives reboots. Re-check it after the next reboot or firmware update. Add a "reset pin" button for admins (today it is only `PUT /api/nvrs/:id` with `"tlsPin": ""`).
- **Small leftovers from the review:**
  - `media.js` `secureChannel` uses `Buffer.concat` without a cap (direct mode only).
  - `cpav.js` sub-channel parser: could switch to `createFrameReader`.
- **Before going live on test8:**
  - the sub-link must come from the same public IP as the main session (true on the LAN; untested behind the remote site's NAT);
  - deploy approval;
  - pointing CP Plus Auto Connect back at test8 (today it points at this PC, 192.168.1.35:7000).
- **CP Plus recorder overheating:** two CPU 80 °C alarms on 2026-12-21. Check its ventilation before testing more than 2 streams.
