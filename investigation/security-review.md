# Security review: NVR Viewer, ISUP gateway, deploy config

Date: 2026-12-22. Scope: `nvr-viewer/` (server and UI), `isup-gateway/`, `deploy/nvr-platform/`
(compose.yaml, Caddyfile, env.example) and the running VM.

Model under review: one admin login (Caddy Basic Auth) in front of the app. There are no users or roles
yet, and that is by decision, so "no roles" is not listed as a finding. The recorders dial in from the
internet on 7000 (CP Plus Auto Connect) and 7660-7662 (Hikvision ISUP).

Method: the code was read, and every finding below was checked against the line it cites. `npm audit`
was run. The VM was checked read-only: container list, users, listeners, and whether secret variables
are set (a count of lines only, never the values). Plain HTTPS requests were sent to the public URL
(headers, 401, TLS). Nothing was changed on the VM and no recorder was touched. This file holds no
secret values.

## Summary

| Severity | Count |
|---|---|
| CRITICAL | 0 |
| HIGH | 1 |
| MEDIUM | 9 |
| LOW | 7 |

No CRITICAL issue. The app's own controls are solid:
- CSRF guard, no `innerHTML`, strict id regexes on every file route;
- passwords never returned by the API, body and job limits.

The risk is at the edges:
- the first sign-in of a CP Plus recorder (HIGH-1);
- what can reach the app without passing Caddy;
- the Caddy front door itself (headers, rate limit, self-signed TLS);
- container hardening of the app;
- the plaintext ISUP media links.

First pass (review only): nothing was fixed. Second pass, same day (local only, **not deployed**):
see "Fix status" below. The deploy steps are in `investigation/vm-footprint.md` sections 13 and 14.

### Fix status (2026-12-22, second pass)

| Finding | Status | Commits |
|---|---|---|
| HIGH-1 CP Plus trust on first use | **Fixed in code.** No login until an admin approves the certificate on the recorder's page (fingerprint and source address shown); unknown, unapproved and wrong certificates are closed alike before login; "Forget certificate" for a replaced recorder. Records that already have a pin (NVR001) keep working. | `34e2c7d`, `9012cb0` |
| MEDIUM-2 password kept when the address changes | **Fixed in code.** A changed address, port or Recorder ID needs the password again (server and edit dialog). | `4257151` |
| MEDIUM-4 security headers | **Fixed in the deploy files.** CSP (theme and go2rtc script hashes), `X-Frame-Options SAMEORIGIN` / `frame-ancestors 'self'` (the app frames its own player pages), nosniff, `Referrer-Policy no-referrer`; HSTS commented until a real domain. Self-signed TLS stays until a domain exists. | `b92cbf0` |
| MEDIUM-5 root container | **Fixed in the deploy files.** uid 10001, `cap_drop: [ALL]`, read-only root, tmpfs `/tmp`. Needs a one-time `chown` of the data volume on deploy. | `deab567`, `e579673` |
| MEDIUM-6 Node 20 | **Fixed in the Dockerfile** (Node 24). | `deab567` |
| MEDIUM-8 port 7000 fill | **Fixed in code.** 64 handshakes shared by unknown addresses, 32 for an address a recorder signed in from, 15 s dial-to-login. | `1c2bbda` |
| LOW-1 internal addresses as recorders | **Fixed in code.** Loopback, link-local/metadata, 0.0.0.0, odd IPv4 spellings and container names refused (loopback allowed only while the server listens on loopback, for mock recorders). A DNS name that resolves to such an address is not caught (that needs a check at connect time). | `4257151` |
| LOW-4 raw device IDs in gateway logs | **Fixed in code.** Printable-only, cut to 32, rate-limited pre-auth lines. | `b775da3` |
| LOW-5 IPv6 through docker-proxy | **Fixed in the deploy files** (ports published on `0.0.0.0:` only). | `e579673` |
| LOW-7 7663/7664 published while off | **Fixed in the deploy files** (commented out until events or talk are turned on). The `mqtt`-mode and unknown-ID part stays pending. | `e579673` |
| MEDIUM-1, MEDIUM-3, MEDIUM-7, MEDIUM-9, LOW-2, LOW-3, LOW-6 | **Pending**, as listed below. MEDIUM-7 (encrypted ISUP links) and LOW-2 (go2rtc/relay tokens) were deliberately left for later. | |

---

## HIGH

### HIGH-1: CP Plus Auto Connect trusts and pins whoever signs in first under a Registration ID

- **Where:** `nvr-viewer/src/cpplus/autoconnect.js:80-82` (`if (!nvr.tlsPin) return true;`), `:117`
  (`await session.login(nvr.username, nvr.password)`), `:126` (`await pinFirstUse(session, nvr)`).
  Also `nvr-viewer/src/cpplus/session.js:161` (`rejectUnauthorized: false`).
- **What happens:** a CP Plus recorder is identified only by the Registration ID it sends in the clear
  on port 7000. This is a short, device-chosen string, often something like `NVR001`. The real proof of
  identity is the TLS certificate pin, but the pin is only set after the first successful sign-in. So
  while a record has no pin, anyone who dials in with that ID:
  - gets the app's login (a Dahua challenge-response hash), and
  - has their certificate pinned.

  A record has no pin when the recorder has just been added, when the pin was cleared after a reset,
  and when its Registration ID was edited (`store.js:34` drops the pin).
- **Exploit:**
  1. The admin adds a recorder with Registration ID `SHOP1`.
  2. Before the real recorder's next redial, an attacker connects to 7000 and sends `SHOP1`, using any
     self-signed certificate.
     - The ID can be guessed or enumerated: unknown IDs are closed before login, while known and
       unpinned IDs get a realm request, so the two answer differently.
     - 8 tries at once per address are allowed.
  3. The app sends the login hash. The attacker can crack it offline to get the recorder's password,
     and the app now pins the attacker's certificate.
  4. From then on the real recorder is refused as "different TLS certificate". The attacker can feed
     fake recording lists and fake video until someone clears the pin by hand.
- **Fix (pending, not small):**
  - Do not pin automatically on a dial from the internet. Hold a first sign-in as "waiting for
    approval" and show the certificate fingerprint and source IP in the recorder's page. Send the login
    only after the admin approves, or let the installer enter the fingerprint when adding the recorder.
  - Until then, close unknown and unpinned IDs the same way, so IDs cannot be enumerated.
  - Optionally have the app generate a long random Registration ID for each new recorder.

---

## MEDIUM

### MEDIUM-1: The app has no login of its own; anything on the docker network or the VM reaches it without Caddy

- **Where:**
  - `nvr-viewer/Dockerfile:33` (`NVR_APP_HOST=0.0.0.0`);
  - `deploy/nvr-platform/compose.yaml:29-31` and `:67-69`: nvr-viewer and isup-gateway share the
    `nvr` network;
  - `nvr-viewer/src/web/guard.js:29`: any IP-literal Host passes (`isIP(name) !== 0 || ...`);
  - `guard.js:41` and `:59`: a request with no `Origin` passes the CSRF check.

  Caddy's `basic_auth` (`Caddyfile:21`) is the only gate.
- **Exploit:** the isup-gateway container runs Hikvision's closed-source SDK. That SDK parses internet
  traffic on 7660-7662 and ships with OpenSSL 1.0.0 (see LOW-6). A memory bug there gives code execution
  in that container. From there, `curl -H 'Host: 1.2.3.4' http://nvr-viewer:8787/nvr/api/nvrs` has full
  admin control with no password:
  - add or delete recorders;
  - apply recorder network settings;
  - collect recorder passwords with MEDIUM-2.

  Any local process on the VM can do the same through the container IP.
- **Fix:**
  - Have Caddy add a shared secret header (`reverse_proxy nvr-viewer:8787 { header_up X-NVR-Proxy-Key
    {env.NVR_PROXY_KEY} }`). The app checks it with `timingSafeEqual` in `checkRequest` and
    `isUpgradeAllowed`; loopback stays exempt for the healthcheck.
  - Also split the networks: Caddy with nvr-viewer on one network, isup-gateway with nvr-viewer on
    another.

### MEDIUM-2: Editing a recorder keeps its stored password even when the address changes

- **Where:** `nvr-viewer/src/web/routes.js:78` (`const keepPassword = existing && isEmpty(body?.password);`)
  and `:84`. The ISUP key next to it is only kept when the ID is unchanged (`:80-81`), but the password
  has no matching check on host or ports.
- **Exploit:** someone holding the admin session, or reaching the app through MEDIUM-1:
  1. Sends `PUT /api/nvrs/<id>` with `host` set to their own server and no password.
  2. Opens Live.
  3. go2rtc connects to `rtsp://user:pass@attacker:554/...` (`nvr-service.js:50-51`). The attacker
     answers 401 Basic and receives the recorder password in plaintext. ISAPI gives a Digest hash
     instead.

  This breaks the rule "the page can never read passwords back".
- **Fix:** in `readValidNvr`, keep the stored password only when `host`, every port, `useHttps` and
  `vendor` are unchanged. Otherwise ask for the password again.

### MEDIUM-3: The one internet-facing login has no rate limit or lockout

- **Where:** `deploy/nvr-platform/Caddyfile:19-25`. There is no rate limit, IP allowlist or fail2ban, and
  the VM firewall (`ufw`) is inactive. Only the AWS security group filters traffic.
- **Exploit:**
  - Unlimited online guessing of the single admin password.
  - Each wrong `Authorization` header costs Caddy a bcrypt compare, so a flood of them uses up CPU on
    the 4-core VM. That is a cheap denial of service.
- **Fix (best first):**
  - VPN (WireGuard or Tailscale) or a source-IP allowlist for 443.
  - Otherwise fail2ban on Caddy's 401s, or the `caddy-ratelimit` module.
  - Keep the password long and random.

### MEDIUM-4: No security headers; TLS is self-signed

- **Where:**
  - No `X-Frame-Options`, `frame-ancestors`, `Content-Security-Policy`, `Referrer-Policy` or HSTS
    anywhere in `nvr-viewer/src` or the Caddyfile (grep finds none).
  - `nvr-viewer/src/app.js:112` serves `index.html` without them.
  - `Caddyfile:14` uses `tls internal`. The VM's live certificate is issued by "Caddy Local Authority"
    and is not trusted by browsers.
- **Exploit:**
  - Clickjacking: a hostile page frames `/nvr/` while the admin's browser holds the Basic credentials,
    then tricks clicks through "Delete recorder" or "Apply". The UI confirmations are just more clicks.
  - Because users are taught to click through the certificate warning, a man-in-the-middle on their
    network can capture the Basic credentials.
- **Fix:**
  - In the Caddyfile, inside `handle /nvr/*`, add `header { X-Frame-Options DENY;
    Content-Security-Policy "frame-ancestors 'none'; default-src 'self'; ..."; X-Content-Type-Options nosniff;
    Referrer-Policy no-referrer }`. `index.html:10` has an inline script: hash it or move it to a file.
  - Move to a real domain with Let's Encrypt (set `DOMAIN` and `TLS_EMAIL`), then add HSTS.

### MEDIUM-5: The nvr-viewer container runs as root with default capabilities and a writable root filesystem

- **Where:**
  - `nvr-viewer/Dockerfile` has no `USER` line.
  - `deploy/nvr-platform/compose.yaml:12-35` has `no-new-privileges`, `mem_limit` and `pids_limit`, but
    no `cap_drop` or `read_only`.
  - Confirmed on the VM: the process runs as uid 0, `ReadonlyRootfs=false`, `CapDrop=[]`.
- **Why it matters:** this container takes untrusted bytes from the internet: the 7000 listener, plus
  recorder video through ffmpeg and go2rtc. A parser bug lands as root with default capabilities. The
  gateway container is already hardened properly (non-root, `cap_drop: [ALL]`, `read_only`, tmpfs).
- **Fix:**
  - In the Dockerfile: `RUN useradd --system app && mkdir -p /data && chown -R app /app /data`, then
    `USER app`. Port 7000 is above 1024, so no capability is needed.
  - In compose: `cap_drop: [ALL]`, `read_only: true`, `tmpfs: [/tmp]`, with `/data` the only writable
    volume.
  - Check where go2rtc writes its config first.
  - The existing volume will need a one-time `chown`.

### MEDIUM-6: The app's container runs Node 20, which is end-of-life

- **Where:** `nvr-viewer/Dockerfile:4` (`FROM node:20-bookworm-slim`). The VM runs `v20.20.2`. Node 20
  left maintenance in April 2026 and gets no more security releases, yet it runs the internet-facing
  7000 listener. Development already uses Node 24 (local `v24.15.0`).
- **Fix:** `FROM node:24-bookworm-slim`, then run the test suite and rebuild.

### MEDIUM-7: ISUP video, playback and talk links are not authenticated or encrypted

- **Where:**
  - `isup-gateway/src/live.cpp:44-60`: a live link is matched by the device's session id alone; the
    comment says the SDK leaves `szDeviceID` empty.
  - `isup-gateway/src/playback.cpp:97-100`: a link with session id 0 and channel 0 matches any pending
    playback.
  - The listen parameters are zeroed (`live.cpp:94` `memset`), and no file sets `byLinkEncrypt`, so the
    links are plaintext.
  - The SDK callback carries no peer address, so the gateway cannot check that the link comes from the
    registered device. Registration on 7660 is key-checked; 7661, 7662 and 7664 are not.
- **Exploit:** while a live view waits for the device's upload (up to 15 s) or a playback is pending, an
  internet host connects to 7661 or 7662 and claims the session. It guesses a small session id, or for
  playback may need none at all. It can then:
  - feed fake video into live view, playback and saved clips;
  - with talk turned on, receive the operator's microphone audio.

  All ISUP video also crosses the internet unencrypted.
- **Fix:**
  - Set `byLinkEncrypt = 1` on the preview, playback and talk listeners, and turn on stream encryption
    on the recorders.
  - Require an exact, non-zero session id and channel for playback.
  - Keep pending windows short.

### MEDIUM-8: Port 7000 can be filled from a few dozen addresses

- **Where:** `nvr-viewer/src/cpplus/autoconnect.js:37` (`MAX_CONNECTIONS = 512`, shared by handshakes,
  sessions and sub-links), `:42` (8 handshakes per IP), `:178` (`server.maxConnections`).
  `session.js:28,79`: a handshake may last 3 × 15 s = 45 s.
- **Exploit:** 64 addresses × 8 slow handshakes (one byte every few seconds, under the 4 KB pre-TLS cap)
  hold all 512 slots and simply reconnect. New dials are then dropped silently:
  - recorders redialling after a network blip;
  - every new video sub-link, so live view and playback fail.
- **Fix:**
  - Give handshakes their own cap (for example 64 in total), checked before the global one, so sessions
    and sub-links always have room.
  - Shorten the pre-TLS deadline to about 5 s.
  - Consider a per-/24 limit.

### MEDIUM-9: The ISUP shared key is in use

- **Where:**
  - `isup-gateway/src/registry.cpp:87-96`: a device without its own key may register with the shared
    `ISUP_KEY` if it is listed in `ISUP_DEVICES`.
  - On the VM both variables are set (checked by line count only).
- **Why it matters:** the device-ID allowlist limits who may use the shared key, which is good. But one
  leaked key (from any recorder's web page, an installer's notes, or a backup) lets anyone register as
  any listed device ID. A second registration with the same ID replaces the entry (`registry.cpp:16`),
  which hijacks that recorder's live video and playback.
- **Fix:** give every recorder its own key (the app already supports per-recorder keys and syncs them),
  then empty `ISUP_KEY`. Log a warning when an online ID is replaced from a different IP.

---

## LOW

### LOW-1: "Test connection" and recorder addresses can point at internal hosts (admin only)

`nvr-viewer/src/validation.js:36-39` accepts any hostname or IP, including `127.0.0.1`, `isup-gateway`
and `169.254.169.254`. `POST /api/nvrs/test` (`routes.js:313-322`) then probes the address. Response
bodies are not returned (`isapi/client.js:51-65`), but the different error codes turn it into a port
scanner for whoever holds the login.

**Fix:** refuse loopback, link-local (169.254/16, fe80::/10) and the compose service names. Keep RFC1918
addresses allowed, because recorders live there.

### LOW-2: Loopback services inside the app container have no auth

- `nvr-viewer/src/isup/sound-relay.js:21,59`: `127.0.0.1:8788` forwards any `/live/...` request to the
  gateway with the gateway token added.
- `nvr-viewer/src/media/go2rtc.js:92`: go2rtc RTSP on `127.0.0.1:8554` has no user or password.

Only code already running in the container can reach these.

**Fix (optional):** a random token on the relay, as `cpplus/live-video.js:109-112` already does, and an
RTSP user and password in the go2rtc config.

### LOW-3: Recorder passwords are stored in plaintext at rest

`nvr-viewer/src/store.js:61` writes `nvrs.json` with mode 0600 in the `nvr-viewer-data` volume. Settings
backups (`settings-change/backup-store.js:19-21`, 0600 files in a 0700 folder) can hold the recorders'
own e-mail and DDNS passwords. This is acceptable for a single-host appliance, but a copied volume or VM
snapshot exposes every recorder login.

**Fix (optional):** AES-GCM on the credential fields, with the key in `secrets/`.

### LOW-4: The gateway logs device-supplied IDs raw, before authentication

`isup-gateway/src/registry.cpp:130,170,176` (`printf("registration refused: %s ...", id.c_str())`) print the device ID (up to 256 bytes, any
bytes) for refused registrations, with no rate limit. Anyone on the internet can forge or flood log
lines. Docker log rotation (10 MB × 3) bounds the disk use. The Node side already cleans these up
(`cpplus/log-limit.js` `shortId`).

**Fix:** keep printable characters only, cut to 32, and rate-limit "refused" lines per address.

### LOW-5: Published ports listen on IPv6 through docker-proxy

On the VM, 7000, 7660-7662, 80 and 443 also listen on `[::]`. If the instance ever gets an IPv6 address
and the security group allows `::/0`, IPv6 clients reach the app with the bridge gateway's IPv4 as their
source. Every IPv6 dialler would then share one "8 handshakes per IP" budget, and the sub-link
same-address check would weaken.

**Fix:** publish as `"0.0.0.0:7000:7000"` and so on, or keep IPv6 off.

### LOW-6: The ISUP SDK bundles OpenSSL 1.0.0 (end-of-life since 2019)

`isup-gateway/sdk/lib/libssl.so.1.0.0` and `libcrypto.so.1.0.0` are linked in by
`isup-gateway/Dockerfile:22-23`. They are vendor binaries and cannot be patched here. The gateway
container is already confined (non-root, no capabilities, read-only), which is the right mitigation.
This is the reason MEDIUM-1 (network split and proxy secret) matters.

**Fix:** ask the vendor for an SDK build on a supported OpenSSL. Keep the confinement.

### LOW-7: Repo compose publishes the event and talk ports even when they are off

`deploy/nvr-platform/compose.yaml:62-64` publishes 7663 (tcp and udp) and 7664 even when
`ISUP_ALARM_ENABLE` and `ISUP_TALK_ENABLE` are 0. The VM currently publishes only 7660-7662 (it has
drifted from the repo file), and nothing listens on those ports. If events are turned on in `tcp` or
`udp` mode, alarm content picks its own device ID (`isup-gateway/src/alarm.cpp:94-96`) and is not
checked against the registry.

**Fix:**
- Publish 7663 and 7664 only in an override file used when the feature is on.
- Use `mqtt` mode for events, and drop events from device IDs that are not registered.

---

## Checked and fine

- **Dependencies:**
  - `npm audit` (all deps and `--omit=dev`): 0 vulnerabilities. There are only 2 runtime deps
    (`fast-xml-parser`, `zod`).
  - go2rtc v1.11.0 is pinned and checked by SHA-256 in the Dockerfile.
  - `caddy:2-alpine` is a floating tag, which picks up 2.x fixes on pull.
- **No bypass port:**
  - 8787 (app), 1984 (go2rtc API, `127.0.0.1` with a random password), 8554, 8081 and 8082 (gateway API
    and talk) are not published. The VM confirms only 22, 80, 443, 7000 and 7660-7662 listen publicly.
  - The gateway API needs a Bearer token (at least 16 characters, compared in constant time).
- **Caddy on the VM:**
  - `/nvr/` returns `401` with `WWW-Authenticate: Basic`, `/` redirects to `/nvr/`, and HTTP redirects
    to HTTPS (308).
  - TLS 1.1 is refused; TLS 1.3 is offered.
- **CSRF:** `guard.js:54-68`.
  - State-changing methods need `Origin` equal to `Host`, and `Sec-Fetch-Site` must not be
    `cross-site`.
  - POST, PUT and PATCH need `application/json`, so form and text/plain "simple requests" fail.
  - DELETE needs a preflight that is never answered.
  - WebSocket upgrades check Host and Origin (`guard.js:78`).
  - No GET changes state in a way that matters.
- **Path traversal:** strict id regexes on every file route:
  - clips: `mp4-jobs.js:16`;
  - evidence: `packs.js:14`;
  - bookmarks: `BOOKMARK_ID_RE`;
  - previews: `NVR_ID_RE`;
  - backups: `backup-store.js:12-13`.

  Static files are decoded, resolved, checked with `startsWith(root+sep)` and filtered by an extension
  allowlist. Download names are cleaned (`send-file.js` `safeName`).
- **Media proxy and SSRF into go2rtc:**
  - Only the three go2rtc player files and stream names matching `STREAM_NAME_RE` are passed through
    (`media-proxy.js:9,15`). go2rtc's `/api/config` and `/api/streams` cannot be reached.
  - Recorder user and password are `encodeURIComponent`-ed into sources (`nvr-service.js:50`).
  - Every `ffmpeg:` source has a fixed prefix, so `exec:` and `#raw=` cannot be injected.
- **XSS:**
  - `public/` has no `innerHTML`, `insertAdjacentHTML`, `outerHTML`, `document.write`, `eval` or
    `new Function`. The only exception is the constant SVG paths in `icons.js`.
  - Rendering uses `el()` with `textContent` (`dom.js`), so recorder and camera names, bookmark notes
    and event text are safe.
  - The evidence certificate HTML escapes every value (`certificate.js`).
  - The watermark text goes through a file with `expansion=none`, so drawtext injection is not possible.
- **Secrets in responses and logs:**
  - `toPublic` (`store.js:25-28`) strips the password and ISUP key from every response.
  - go2rtc and ffmpeg output pass through `redactUrls`.
  - Clients get a generic 500 message.
  - `gateway.env` and `secrets/` are git-ignored; `git ls-files` shows only `.example` files.
  - On the VM, `secrets/` is 700 and `.env` is 600, both owned by root.
- **Settings-change writes:**
  - Only the admin can make them, and CSRF is blocked as above.
  - Values are checked by type and length, and text rejects `<>&"` (`settings-change/fields.js`).
  - Network fields need `confirm: true`. One change runs per recorder at a time.
  - Undo works only on an applied change and is refused if the setting changed since.
  - Replaying a request rewrites the same value.
  - Restore takes only a server-side snapshot id, checks the serial, and takes a safety backup first.
  - There is no backup upload route.
- **Rate and resource limits:**
  - JSON bodies are capped at 64 KB.
  - Clip jobs: 4 at once, 200 kept, a byte cap and a disk check.
  - Evidence: 1 running, 5 queued, 50 kept.
  - Playback streams: 16, maximum age 8 h. CP Plus playback sessions: 64, with an 8 MB buffer cap.
  - SSE: 32. Talk: 1 per recorder, 4 in total.
  - Auto Connect: 4 KB before TLS, a 1 KB first frame, 1 MB frames.
- **CP Plus link after pinning:** the main link and sub-links are TLS. Sub-links are refused without a
  pin and must come from the main session's IP.
- **RPC console:** off in the deployment (`NVR_APP_RPC_CONSOLE: "0"`).

## Not verifiable from code (needs device or SDK tests)

- Whether go2rtc v1.11.0's own `stream.html`, served from the app's origin, has any DOM XSS.
- Whether the ISUP SDK passes playback links with session id 0 or channel 0 to the callback (affects
  how easy MEDIUM-7 is).
- Whether the SDK can raise "device online" for a keyless older-protocol registration that reports
  version 5 (`registry.cpp:98-129` relies on that version byte).
- Whether CP Plus devices accept the 8-character gen1 value alone as a login. That would make the hash
  in HIGH-1 crackable whatever the password strength.

## Pending fixes

No fix was applied in this pass. Owner area and size for each:

| # | Fix | Files | Size | Note |
|---|---|---|---|---|
| HIGH-1 | Approve the first CP Plus certificate before sending the login; no auto-pin; same answer for unknown and unpinned IDs | `src/cpplus/autoconnect.js`, store, recorder UI | Medium | Needs a UI step |
| MEDIUM-1 | Caddy proxy-secret header checked by the app; split the docker networks | `Caddyfile`, `compose.yaml`, `src/web/guard.js` | Small to medium | Change the VM and the app together |
| MEDIUM-2 | Ask for the password again when host, ports, https or vendor change | `src/web/routes.js` `readValidNvr`, recorder form | Small | |
| MEDIUM-3 | VPN or IP allowlist, or fail2ban or a rate limit on 401s | VM, `Caddyfile` | Small to medium | Ops decision |
| MEDIUM-4 | Security headers in Caddy; real domain plus Let's Encrypt, then HSTS | `Caddyfile`, `public/index.html` (inline script) | Small | CSP needs testing with live video and the lab |
| MEDIUM-5 | Non-root user, `cap_drop: [ALL]`, `read_only`, tmpfs | `nvr-viewer/Dockerfile`, `compose.yaml` | Small | One-time `chown` of the data volume |
| MEDIUM-6 | Node 24 base image | `nvr-viewer/Dockerfile` | Small | Run the tests, rebuild |
| MEDIUM-7 | `byLinkEncrypt = 1`; strict session and channel match for playback | `isup-gateway/src/live.cpp`, `playback.cpp`, `talk.cpp` | Medium | Needs a real-device test |
| MEDIUM-8 | Separate handshake cap; shorter pre-TLS deadline | `src/cpplus/autoconnect.js`, `session.js` | Small | |
| MEDIUM-9 | Per-recorder ISUP keys, then empty `ISUP_KEY` | recorder records, VM `secrets/gateway.env` | Small | Ops |
| LOW-1 | Block loopback, link-local and service names as recorder hosts | `src/validation.js` | Small | |
| LOW-2 | Token on the sound relay; go2rtc RTSP auth | `src/isup/sound-relay.js`, `src/media/go2rtc.js` (media: other agent's area) | Small | |
| LOW-3 | Encrypt credentials at rest | `src/store.js`, `settings-change/backup-store.js` | Medium | Optional |
| LOW-4 | Clean up and rate-limit gateway log lines | `isup-gateway/src/registry.cpp`, `alarm.cpp` | Small | |
| LOW-5 | Bind published ports to IPv4 | `compose.yaml` | Small | |
| LOW-6 | Newer SDK from the vendor | vendor | n/a | |
| LOW-7 | Publish 7663 and 7664 only when on; mqtt events; drop unknown IDs | `compose.yaml`, `isup-gateway/src/events.cpp` | Small | |
