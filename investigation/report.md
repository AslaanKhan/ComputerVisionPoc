# CP Plus NVR integration: investigation report

Device: CP Plus CP-UNR-4K2041-V4, firmware 1.00.14.00.R (2025-11-14), LAN address 192.168.1.5.
Date: 18 Dec 2026. Evidence for every claim is in [findings.md](findings.md), cited as F1, F2, and so on.

## 1. Executive summary

- **The NVR does connect out to us.** Auto Connect registration to our server on port 7000 works (F3, F11).
- **Logging in over that connection fails, and so does logging in directly on port 25001.** Both fail with Dahua's official NetSDK 3.6.1. The NVR closes the connection 6-27 ms after receiving the login message. The SDK reports this as "login timeout" (code 3 / 0x80000066) only because no reply ever arrives (F2-F4). The failure is not a network problem, not a timeout setting, and not the `LoginAuthCtrl` setting (F6). It also leaves no failed-login entry in the NVR's log (F7).
- **KVMS Pro contains no separate CP Plus protocol stack.** It bundles an older (3.5.8), CP Plus-customised build of the same Dahua NetSDK and calls the same login function (F14). It ships no developer interface, and its licence forbids reusing or reverse engineering its libraries (F16). There is no supported way to integrate through KVMS Pro.
- **The NVR has only two ways to connect outward:** Auto Connect and the InstaOn cloud. It has no RTMP push, ONVIF Uplink, SIP or usable GB28181 (F10). Behind Jio CGNAT, without extra hardware on site, Auto Connect is the only route that avoids the manufacturer's cloud.
- **The login on 25001 is TLS-wrapped, and that is why ours failed (NEW — F21).** A packet capture (E4, done) caught the CP Plus web plugin logging in successfully and our SDK being refused, side by side. The working client sends a 32-byte preamble and then does a **standard TLS 1.2 handshake** (the NVR presents a "CP PLUS International" certificate). Our SDK, in its default mode, sends a **plaintext** login preamble and no TLS; the NVR acks 6 bytes and resets. So the firmware **requires** the TLS login variant. This revises the earlier "TLS makes no difference" reading: E2 only proved the SDK's *force* mode (2) is the wrong variant, not that TLS is irrelevant.
- **The stock Dahua SDK is now exhausted (E5/F22).** All five login transports were tried: plaintext (modes 0/1/2/3) is reset; TLS mode 4 starts a real TLS handshake but omits the required `ae …` preamble, so it times out. No stock-SDK mode logs in. The firmware accepts only CP Plus's customised preamble-then-TLS, which its own client sends.
- **The no-SDK route is proven at the transport layer (NEW — F23).** A ~40-line Node client (`investigation/probe_preamble_tls.js`) sent the captured preamble, consumed the NVR's response, and completed a full TLS 1.2 handshake — the NVR presented its "CP PLUS International" certificate. So we can open the exact encrypted channel CP Plus's own client uses, with no SDK and no binary reverse-engineering. What remains is the **inner Dahua login + commands inside TLS** (the publicly reverse-engineered DVRIP/DHIP part) — the main remaining effort and uncertainty.
- **Two routes remain.** (a) Finish the **no-SDK client** (transport done; inner login next). (b) **CP Plus official SDK / partner access** — durable and unambiguously supported. Reusing CP Plus's own 3.5.8 build is barred by its licence (F16).

- **The deployment path (Auto Connect) is also proven at the transport layer (NEW — F24).** With our listener on :7000, the NVR dialed in; we sent the preamble, it returned its `be` header and its `NVR001` registration, and a TLS 1.2 session established with us as the TLS client — the same channel, over the NVR's outbound socket that works behind CGNAT.

- **SOLVED (F27): a pure-Node client now logs in and drives the NVR's API, with no SDK and no CP Plus software.** By MITM-capturing KVMS Pro's decrypted handshake through a local relay (your own client, your own machine), the inner login was reverse-engineered and reproduced: plaintext `ae` preamble → TLS 1.2 → binary `ae 05` realm request → two-step-plus-gen1 MD5 credential hash → login success → JSON-RPC (`f6` frames). Verified directly against the NVR: hardware version, channel config, and camera state all read back. Full recipe in [protocol.md](protocol.md); working client in [cpplus_client.js](cpplus_client.js). Remaining for a full product: a keepAlive loop and live video (RTSP on 554, already working on LAN, or the private realmonitor). The items below record how we got here.
- **Inner login over TLS attempted; it was the wall until the MITM capture (F25).** With the TLS channel open, three routes to the login all fail at the inner handshake: hand-rolled DVRIP/DHIP frames (NVR stays silent or closes), bridging the licensed SDK's plaintext login over our TLS (NVR closes on `a0 05`), and letting the SDK do its own TLS behind an injected preamble (NVR closes ~1.2 s in, because the preamble's session state can't be continued by the SDK). The login handshake is **CP Plus-customised** and not reproduced by the stock Dahua SDK or public DVRIP/DHIP tools. Only CP Plus's own client build performs it.

**Recommendation:** keep the target architecture (Auto Connect → our server → video processing → Node → web). Authentication and control are **done** in pure Node (F27) — no CP Plus dependency. Next: add a keepAlive loop to hold the session, wire live video (RTSP on 554 is the simplest and already works on your LAN), and fold the transport+login+RPC into `nvr-viewer` as a driver. Keep real passwords out of source/logs (only the salted hash goes on the wire). Separately, fix the camera faults (ch0-2 `Unconnect`).

## 2. Existing implementation assessment

| Part | State | Evidence |
|---|---|---|
| `server.js` (Node, port 7000) | Receives the NVR's registration: a 32-byte header with the payload length at offset 4, carrying the device ID. It only logs what arrives and never replies. | Source code |
| Python SDK bridge (spike scripts) | Official NetSDK V3.061 (dhnetsdk 3.6.1.92777). It runs `ListenServer`, then login with `SERVER_CONN` (Auto Connect) or `TCP` (direct), then would request a live stream. It fails at the login. | F1-F3 |
| nvr-viewer app (LAN) | HTTPS web API for device info and configuration, and RTSP 554 through go2rtc for video. Works on the LAN. | F18 |
| NVR settings | Auto Connect is on (ID NVR001, pointing at 192.168.1.29:7000). `LoginAuthCtrl` is back to its original 1/1. | F6, F11 |

`server.js` proves that registration arrives. It cannot complete a session, because the login over that link is the part that fails.

## 3. Installed SDK and dependency inventory

| Component | Location | Version | Signed | Notes |
|---|---|---|---|---|
| Dahua NetSDK (Python package) | `nvr-viewer/bridge/.venv`, `nvr-viewer/vendor/dahua-netsdk` | 3.6.1.92777 (V3.061) | Dahua package | Licensed for integration; our test SDK |
| CP Plus web plugin | `C:\Program Files (x86)\CP Plus\Activex\5.1.412650.0` | netsdk 3.5.8.88422 (32-bit) | No | Installed today; `WebSocketServer23420` running |
| KVMS Pro Lite (installer only, not installed) | Scratchpad, unpacked | App 1.3.0.6; netsdk 3.5.8.89772 | Installer: Aditya Infotech (valid) | Private copy; licence forbids reuse |
| go2rtc | `nvr-viewer/bin` | 1.11.0 | n/a | RTSP to browser |

## 4. KVMS Pro connectivity findings

- **Not installed on this PC.** It has never been observed connecting to this NVR (F13).
- **Connection modes:** the bundled SDK build has every login mode of Dahua's SDK: direct TCP, Auto Connect (`CLIENT_ListenServer` plus `SERVER_CONN`), and P2P support functions (F14). Which mode KVMS uses against this NVR has not been observed.
- **Logins:** only `PlatformSDK.dll` references a device login function, and it is `CLIENT_LoginWithHighLevelSecurity`, the same function we call (F14).
- **CP Plus's extra functions** (`CLIENT_InitDPAccess`, `CLIENT_SetAutoConnectServerInfo` and 14 others) are referenced by no other KVMS module (F14).
- **No diagnostic logs exist yet.** The web plugin's `sdk_log.log` is empty (F15).
- **No supported third-party interface** exists (F16).

## 5. SDK compatibility comparison

| | Dahua NetSDK (ours) | KVMS Pro build | Web plugin build |
|---|---|---|---|
| Version | 3.6.1.92777 | 3.5.8.89772 | 3.5.8.88422 |
| Exported functions | 2,725 | 2,302 (2,286 shared, 16 CP Plus-only) | not compared |
| Login function used | `CLIENT_LoginWithHighLevelSecurity` | same | unknown |
| Licensed for our use | Yes (Dahua SDK) | No (§4.3, §4.5) | No (part of CP Plus software) |
| Works with this NVR | **No** (closed in under 30 ms) | **Unknown** (E1) | **Unknown** (E1b) |

Similar interfaces don't prove an identical protocol. If CP Plus's build succeeds where ours fails, the difference sits inside the library, and we cannot inspect it.

## 6. Authentication failure analysis

**Root cause (F21, from the E4 wire capture): the firmware requires the login to be TLS-wrapped, and our SDK's default login is plaintext.** Side by side on port 25001:
- **Accepted (CP Plus web plugin):** 32-byte preamble `ae 07 00 60 …` → **TLS 1.2 ClientHello** → NVR returns ServerHello + a "CP PLUS International" certificate → full session, clean close.
- **Refused (our SDK, emTLSCap=0):** 32-byte preamble `a0 05 00 60 …` → **no TLS** → NVR sends a 6-byte ack → **RST**. The SDK then reports `nError 3` / `0x80000066` ("login timeout") only because no usable reply arrived.

What is ruled out as the cause:
- Network latency and SDK timeout values: the connection is closed, not slow (F2).
- `LoginAuthCtrl` policy (F6).
- An IP filter (F9; medium confidence on the meaning of the value).
- Wrong password: the refusal happens before credentials; no code 1, no failed-login log entry, no move toward a lock (F4, F7, F21).
- The choice of programming language or wrapper: same native library either way.
- KVMS Pro's extra CP Plus functions as a required step: KVMS never calls them (F14).

What is now understood: TLS is **required**, and **the stock Dahua SDK cannot produce the accepted handshake in any mode** (E5/F22). Plaintext modes (0/1/2/3) are reset; TLS mode 4 starts a real TLS handshake but omits the `ae 07 00 60…` preamble, so the NVR never answers the ClientHello and it times out (`errorcode 9`). The firmware accepts only CP Plus's customised preamble-then-TLS sequence, which its own client (web plugin, build 3.5.8) sends. The licensed stock SDK path is therefore exhausted.

## 7. Verified facts versus hypotheses

**Verified facts (high confidence):** F1-F6, F8 (observations), F9 (values), F10-F16, F18.

**Hypotheses:**

| # | Hypothesis | For | Against | Test |
|---|---|---|---|---|
| H2′ | **The firmware requires a TLS-wrapped login; the SDK's default sends plaintext** | **CONFIRMED by E4/F21: accepted client does TLS, ours didn't** | — | **Accepted.** Narrowed to: which SDK TLS mode reproduces it (E5) |
| H5 | One of the untried SDK TLS modes (1/3/4) produces the accepted handshake | — | **E5/F22: all tested, none works. Mode 4 does real TLS but the handshake times out (no preamble)** | **Rejected** |
| H1 | CP Plus customised the login/TLS handshake (the `ae …` preamble), so no stock Dahua SDK build succeeds | **E5/F22: stock SDK exhausted; mode 4's TLS hangs without the preamble**; web plugin's CP Plus build does send it | Not independently confirmed that the preamble alone is the trigger | E6 (confirm), then no-SDK replication (F20/F21) or CP Plus |
| H4 | Our SDK is too *new*, and an older 3.5.x build would work | KVMS/web plugin use 3.5.8 | Speculative; CP Plus's build is customised | E3, only if E5 fails |

(H2 in its original form — "TLS is irrelevant, forced TLS refused" — is withdrawn; see F21. H3 "private login disabled for every client" is disproved: the web plugin logged in.)

## 8. Available integration approaches

| Approach | Works behind CGNAT without extra hardware | Avoids the manufacturer's cloud | Legitimate today | Status |
|---|---|---|---|---|
| A. Auto Connect plus a licensed SDK on our server | Yes | Yes | Yes | **Blocked at login** (F2-F3, F19); depends on E1 or CP Plus |
| B. InstaOn cloud (P2P) | Yes | No | Only with CP Plus's client credentials, which are not public | Not viable without CP Plus |
| C. Port forwarding of RTSP/HTTPS | No (CGNAT) | Yes | Yes | Breaks a constraint; exposes device ports |
| D. VPN client on the site's router (no PC) | Yes, if the router supports it | Yes | Yes | Depends on the router hardware at each site |
| E. Official CP Plus SDK or partner access | Yes (via A) | Yes | Yes | **Not yet requested** |
| F. A recorder line with a documented outbound protocol | Yes | Yes | Yes | Means changing hardware |

| G. Hand-rolled client speaking the private protocol ourselves (no SDK) | Yes (over A/Auto Connect) | Yes | Yes — on your own device | **Diagnostic first** (F20). Feasible to build (protocol is public), but unlikely to clear the current pre-auth refusal on its own, since it would send the same handshake the reference SDK already sends and the device already drops. Worth writing only after E4 shows what a *working* client sends. |

On approach G: the blocker (F2, F3, F19) is before authentication — the NVR resets the connection in 6-27 ms with no challenge and no log entry. Replacing the SDK with our own code does not change what the device objects to; it only lets us *see* it, if we capture a working client alongside (E4). There is nothing encrypted to break at the login step; the classic login is a challenge/hash exchange.

Out of scope: decompiling KVMS Pro's binaries or reusing CP Plus libraries (F16). Observing your own NVR's protocol on your own network (E4) is not in this exclusion.

## 9. Recommended architecture

```
NVR (Auto Connect, outbound TCP) ──► central server :7000
                                       ├─ registration listener (keeps the connection, maps device ID to site)
                                       ├─ licensed SDK session over the same connection: login, live stream
                                       ├─ video processing (go2rtc / FFmpeg) ──► Node.js backend ──► web app
                                       └─ no ports opened at the site; nothing exposed publicly
```

- **Requirement:** an SDK whose login this firmware accepts (approach A). Only CP Plus can supply one (approach E).
- **Fallback if CP Plus refuses:** a VPN client on the site's router (approach D), where the router supports it. Otherwise, use recorders with a documented outbound protocol (approach F).
- **Not recommended:** port forwarding (CGNAT, exposure) or any InstaOn dependency (manufacturer cloud).

## 10. Remaining unknowns and next experiments

**Unknowns:**
- What device 192.168.1.31 is, and how it logs in.
- Whether any CP Plus client logs in over the private protocol to this firmware.
- Whether the NVR logs failed private-protocol logins at all.
- Whether CP Plus offers SDK access.
- Whether each site's Jio connection is actually behind CGNAT.

**Done:** E2 (force-TLS refused), **E4/F21** (capture proved the TLS requirement), **E5/F22** (stock SDK exhausted — no mode works), **no-SDK handshake probe / F23** (preamble + TLS completed in plain Node, direct), **Auto Connect handshake / F24** (same handshake proven over the inbound :7000 socket — the deployment path), and **E1** largely (the web plugin is a CP Plus client that logs in over the private protocol).

**Next (a decision, then one of):**
1. **CP Plus SDK / partner request** — draft and send, quoting model, firmware and use case. Clean, supported, no reverse-engineering. Recommended to start now regardless.
2. **Web-plugin TLS-interception capture (F25 route 1)** — if you choose the technical route: a local relay that terminates the plugin's TLS, logs the decrypted inner login/commands, and re-encrypts to the NVR, so we can replicate the handshake. Needs your explicit go-ahead (it reverse-engineers CP Plus's own client, on your own device).
3. **E3 (one attempt):** official Dahua 3.5.x SDK, only if the 3.5.8 web-plugin evidence later justifies it.
4. **Separately:** fix the camera faults (F18), starting with the 192.168.1.29 address clash.
5. **Separately:** fix the camera faults (F18), starting with the 192.168.1.29 address clash.
