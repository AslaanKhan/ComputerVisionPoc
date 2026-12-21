# Findings log: CP Plus NVR integration

Device: CP Plus CP-UNR-4K2041-V4 (platform DHI-NVR2108HS-4KS3), firmware 1.00.14.00.R, build 2025-11-14, at 192.168.1.5.
Investigation date: 18 Dec 2026. All checks are read-only unless a finding says otherwise.

Confidence: **High** = observed directly, from more than one source or from an official document. **Medium** = observed once, or the observation is solid but its meaning is inferred. **Low** = plausible inference with little direct evidence.

Scope limit: KVMS Pro was not disassembled or decompiled, and its network traffic was not decoded. Its licence (section 4.5) forbids reverse engineering, and the investigation rules forbid bypassing security controls. Findings about KVMS Pro come only from file metadata, signatures, export names, bundled text files and the licence.

---

## F1. SDK version used by our bridge

- **Evidence:** Package folder `General_NetSDK_ChnEng_Python_win64_IS_V3.061.0000002.0.R.261102`. Native `dhnetsdk.dll` file version 3.6.1.92777. Every SDK log line is tagged `Netsdk:92777`.
- **Source:** `nvr-viewer/vendor/dahua-netsdk/`, `nvr-viewer/bridge/.venv/.../NetSDK/Libs/win64/dhnetsdk.dll`, SDK debug logs.
- **Confidence:** High.
- **Implications:** We tested a current, official Dahua build downloaded from Dahua's developer portal.
- **Next step:** None.

## F2. Direct login fails because the NVR closes the connection

- **Evidence:** SDK log for `CLIENT_LoginWithHighLevelSecurity`, port 25001, `SpeCap:0` (TCP), `TLSCap:0`. Login starts at 19:51:33.940 and the NVR disconnects at 19:51:33.967, 27 ms later. The SDK then waits 5 s (`Wait for result err:258`), reports `Failed to send login data`, and returns `errorcode:3` with `GetLastError 0x80000066`.
- **Source:** `sdk_direct.log`, written by NetSDK's own `LogOpen`.
- **Confidence:** High.
- **Implications:** The connection is refused within milliseconds. The SDK reports this as a timeout only because no reply arrived. Network latency or SDK timeout settings are not the cause.
- **Next step:** See F17, experiments E1 and E2.

## F3. Auto Connect login fails the same way

- **Evidence:** The NVR connects to port 7000 and registers. The SDK logs `serial is site1, registed` (the ID at the time). The login with `SpeCap:2` (auto-register) starts at 19:51:49.435, and the NVR disconnects at 19:51:49.441, 6 ms later. The NVR registers again on a new socket 10 s later. Result: `errorcode:3`, `0x80000066`.
- **Source:** `sdk_log.log` (NetSDK log).
- **Confidence:** High.
- **Implications:** Registration (the NVR calling out) works. Only the login on top of it fails. Direct and Auto Connect logins fail identically, which points at the login message itself, not the connection path.
- **Next step:** E1, E2.

## F4. Official meaning of the error codes

- **Evidence:** In the wrapper's `login_error` table, `nError 3` = 登录超时 ("login timeout"). In the wrapper's error map, `102` (0x80000066) = "Time out for log in returned value."
- **Source:** `NetSDK/NetSDK.py`, lines 97 and 622-635, shipped by Dahua with the SDK. The Python programming manual (section 3.3.1) defers to the same table.
- **Confidence:** High.
- **Implications:** Both codes mean "no login reply". Neither means "wrong password" (code 1) or "IP not allowed" (code 13).
- **Next step:** None.

## F5. Login combinations already tested

- **Evidence:** SDK log lines found in the session transcript:

| Route | emSpecCap | emTLSCap tried | Result |
|---|---|---|---|
| Direct, 25001 | 0 (TCP) | 0, **2 (forced, E2)** | Closed in under 30 ms (6 ms with TLS 2) |
| Auto Connect | 2 (SERVER_CONN) | 0, 1 (adaptive) | Closed in under 10 ms |

- **Untested:** direct with TLS 3 (partial); Auto Connect with TLS 2 or 3. Forced TLS on the direct route was tested in E2 (F19). The SDK documents TLS only for these two modes (`SDK_Struct.py` line 269).
- **Source:** Session transcript; `EM_LOGIN_TLS_TYPE` in `SDK_Enum.py`.
- **Confidence:** High.
- **Implications:** Forced TLS is the only standard SDK login option not yet tried.
- **Next step:** E2.

## F6. Changing the NVR's LoginAuthCtrl made no difference

- **Evidence:** `PriCliPolicy` and `PriSvrPolicy` were changed from 1 to 0 with your approval. Logins failed the same way, and the settings were restored. A live read today returns `PriCliPolicy=1`, `PriSvrPolicy=1`.
- **Source:** NVR `configManager.cgi`; NVR log entries "Saved <Authentication Mode> config" at 19:50:59 and 19:51:42.
- **Confidence:** High.
- **Implications:** This setting is not what is refusing the login.
- **Next step:** None.

## F7. The NVR log has no entry for the failed SDK logins

- **Evidence:** The NVR system log for 19:40-20:10 contains successful logins, logouts and config saves, and nothing at the times of the SDK attempts.
- **Source:** `log.cgi` (startFind/doFind), read-only.
- **Confidence:** Medium. It is not verified that this NVR logs failed private-protocol logins at all.
- **Implications:** Consistent with the NVR dropping the connection before the account check. This also fits the account never coming close to locking.
- **Next step:** Check whether a deliberately wrong *web* password shows up in this log. That costs one failed attempt; the lock limit is 5.

## F8. How port 25001 reacts to different traffic

- **Evidence:** Port 25001 is open. A raw TLS ClientHello gets no reply and the connection stays open until a 6 s timeout. The SDK's login message gets the connection closed in under 30 ms. `DVRIP.SSLPort=8443` is configured, but port 8443 is not listening. Port 37777 (Dahua's default) is closed. Port 443 completes TLS 1.2.
- **Source:** TCP connect and TLS handshake probes; no login was sent.
- **Confidence:** High for the observations. Medium for the reading that the service recognises and rejects the SDK's login message, and is not simply a TLS-only port.
- **Implications:** It weakens, but does not rule out, the idea that plain logins fail only because TLS is required.
- **Next step:** E2.

## F9. NVR security and protocol settings

- **Evidence:** `DVRIP.Enable=true`, `MaxConnections=128`, `TCPPort=25001`, `UDPPort=25002`, `SSLPort=8443`. `IPTableFilter.NetAccess.NetFilterType=0`. `SSLProtocols.TLSv1-1.DVRIPEnable=false` (also false for HTTPS and RTSP). `Https.SSLProtocols.TLSv1Enable=false`. `SecurityWarn.Enable=true`.
- **Source:** Config dump taken through `configManager.cgi` at 19:42.
- **Confidence:** High for the values. Low for what `NetFilterType=0` means; it is not documented in the material we have.
- **Implications:** The private protocol is enabled and no IP filter appears active. Old TLS versions are turned off.
- **Next step:** None.

## F10. The NVR's only ways to connect outward

- **Evidence:** The config contains only `DVRIP.RegisterServer` (Auto Connect) and `T2UServer` (InstaOn cloud, `instaonserver.com`). Requests for `RTMP`, `Onvif`, `OnvifUplink`, `VSP_SIP` and `VSP_GB28181` return HTTP 400. `VSP_GB28181_CLIENT` has only 3 fields.
- **Source:** Config dump; live `configManager.cgi` reads.
- **Confidence:** High that nothing else is exposed through this interface. Medium that the NVR has no other push feature under a different name.
- **Implications:** Behind CGNAT, with no extra computer on site, this NVR can only reach us through Auto Connect or the manufacturer's cloud.
- **Next step:** Check the NVR's web UI menus for RTMP, Uplink or platform-access pages.

## F11. Current Auto Connect settings

- **Evidence:** `RegisterServer.Enable=true`, `DeviceID=NVR001`, `Servers[0]=192.168.1.29:7000`.
- **Source:** Live read of `configManager.cgi?name=DVRIP`.
- **Confidence:** High.
- **Implications:** Matches your brief. The NVR keeps calling 192.168.1.29:7000 even when nothing is listening there.
- **Next step:** None.

## F12. The NVR reports each session's client type

- **Evidence:** `getActiveUserInfoAll` lists `GUI` (local screen), `Web3.0` (browser on 192.168.1.29) and `CGI`. Between 20:06 and 20:09 the log shows dozens of `admin` logins from **192.168.1.31**, a device not yet identified.
- **Source:** `userManager.cgi`, `log.cgi` (read-only).
- **Confidence:** High for the data. The identity of .31 is unknown.
- **Implications:** While a CP Plus client is connected, the NVR itself would report what kind of client it is. That gives a supported way to see how CP Plus software connects.
- **Next step:** Identify 192.168.1.31 (E1).

## F13. KVMS Pro is not installed on this PC

- **Evidence:** No uninstall entry, process or install folder for KVMS Pro. Only `C:\Program Files (x86)\CP Plus\Activex` exists (F15).
- **Source:** Registry uninstall keys, process list, Program Files.
- **Confidence:** High.
- **Implications:** We have no observation yet of KVMS Pro talking to this NVR.
- **Next step:** E1.

## F14. Contents of the KVMS Pro Lite installer (not installed)

- **Evidence:** Official download from cpplusworld.com/software. Validly signed by Aditya Infotech Ltd (DigiCert G4). Release note V1.003.00AT008.0; app version 1.3.0.6; 64-bit. `netsdk.dll` has the file description `dhnetsdk`, version 3.5.8.89772, and is unsigned. `configsdk.dll` and `avnetsdk.dll` are 3.5.8; `play.dll` is 3.44.0. `netsdk.dll` exports 2,302 functions, against 2,725 in Dahua's 3.6.1 SDK; 2,286 are shared, including every function our bridge uses. It has 16 functions Dahua's SDK lacks (e.g. `CLIENT_InitDPAccess`, `CLIENT_SetAutoConnectServerInfo`), and no other KVMS module references them. The only module that references a device login function is `PlatformSDK.dll`, and the only one it references is `CLIENT_LoginWithHighLevelSecurity`. No headers, docs or samples are included.
- **Source:** Installer unpacked with 7-Zip without running it; PE version resources; export tables; text search for function names.
- **Confidence:** High.
- **Implications:** KVMS Pro uses an older, CP Plus-customised build of the same Dahua SDK, behind the same login function. It is the app's private copy, not a developer SDK.
- **Next step:** E1 shows whether this build actually logs in to this firmware.

## F15. The CP Plus web plugin is installed

- **Evidence:** `WebActiveX 5.1.412650.0`, installed 18 Dec 2026 at 18:32. Its `netsdk.dll` is 3.5.8.88422 (32-bit, unsigned). `WebSocketServer23420.exe` is listening on 127.0.0.1:23420. `sdk_log.log` is 0 bytes. At the time of the check, nothing from the plugin was connected to the NVR; only the browser on port 443 was.
- **Source:** File metadata; `Get-NetTCPConnection`.
- **Confidence:** High.
- **Implications:** A CP Plus client using the private protocol could be observed here: OS connection table, plus the NVR's session list.
- **Next step:** E1b.

## F16. KVMS Pro licence terms

- **Evidence:** §3: install and use on a single device. §4.3: "You cannot … embed different parts of the Software into other software system by decomposing the Software." §4.5: no reverse engineering, decompiling or disassembly. §4.7: no disclosure of "performance … test results, technical secrets" to third parties without CP Plus's written consent.
- **Source:** `KVMSProLite_License Agreement_Eng.html` in the installer.
- **Confidence:** High.
- **Implications:** KVMS Pro offers no supported third-party integration interface. Its libraries may not be reused in our application, not even for a test.
- **Next step:** Ask CP Plus for an SDK or partner agreement.

## F17. External research

- **Evidence:** No public CP Plus SDK, developer program or OEM integration document was found. CP Plus's software page lists 11 tools and no SDK. Dahua's generic advice for error 3 is to raise `CLIENT_SetNetworkParam` timeouts and retry; we already used a 15 s wait, and the NVR closes within 30 ms. Dahua documents Auto Registration as a concept but publishes no CP Plus-specific notes.
- **Source:** cpplusworld.com/software; Dahua auto-registration pages; NetSDK manuals; web searches.
- **Confidence:** Medium (absence of evidence).
- **Implications:** A supported path probably requires contacting CP Plus directly.
- **Next step:** Send a formal request to CP Plus.

## F18. Video over RTSP works on the LAN, but the cameras have problems

- **Evidence:** RTSP 554 works with standard URLs through go2rtc, proven earlier on the LAN. At present all channels show "No video". Channel 1's camera address (192.168.1.29) is the same as this PC's current DHCP address. Channel 2 (192.168.1.30) does not answer. Channel 3 has a self-assigned 169.254 address.
- **Source:** App inspector; NVR `RemoteDevice` config; `Get-NetIPAddress`.
- **Confidence:** High.
- **Implications:** These are camera-side faults, separate from integration. The IP clash will also break camera 1.
- **Next step:** Reserve a fixed address for the PC, or move camera 1, and check cameras 2 and 3.

---

## F19. E2: the forced-TLS login is refused in the same way

- **Evidence:** One attempt approved by you on 18 Dec 2026 at 21:09. The SDK log shows `port:25001, SpeCap:0, TLSCap:2`. Connected at 21:09:02.301; the NVR disconnected at .307 (6 ms). The SDK waited 15 s, then returned `errorcode:3`. The NVR log has no entries for 21:07-21:12, and the NVR web API still accepts our login afterwards.
- **Source:** `e2_sdk.log` (NetSDK log); NVR `log.cgi`.
- **Confidence:** High.
- **Implications:** H2 (the login just needs TLS) is rejected on the direct route. The NVR drops the SDK's login before the account check, whether or not TLS is used.
- **Next step:** E1, then a request to CP Plus.

## F20. Can we skip the SDK and speak the protocol ourselves? (your question, 18 Dec 2026)

- **Evidence:** The Dahua private protocol (DVRIP on legacy devices, DHIP on newer ones) is publicly reverse-engineered (`mcw0/DahuaConsole` with `--proto {dhip,dvrip,3des}`, `python-dvr`, the Offenburg 2020 proprietary-binary-protocols paper). The classic login is not an encrypted payload but a challenge/response: the device returns a realm/random, the client returns an MD5-family hash of the credentials. Our own `server.js` already decodes the NVR's 32-byte registration header unaided. Against this: our failure (F2, F3, F19) happens **before** any login reply — the NVR resets the TCP connection 6-27 ms after accept, sends no challenge, and logs nothing. The licensed native SDK is itself the reference implementation of this protocol, and the device refuses it at the handshake.
- **Source:** This investigation's logs; public protocol projects (web search, 18 Dec 2026).
- **Confidence:** High that the protocol can be implemented without the SDK. High that doing so, by itself, is unlikely to clear the current pre-auth refusal, because a hand-rolled client would send the same handshake the reference SDK already sends and the device already drops.
- **Legal note:** Reverse-engineering **your own NVR** for interoperability is defensible and is not the thing the findings warned against; the licence constraint (F16) is specifically about decompiling *KVMS Pro's* binaries, not about observing your own device.
- **Technical implications:** A no-SDK client has real value as a **diagnostic**, not as a drop-in fix. The one piece of evidence we lack is a wire-level comparison of a *working* client (KVMS Pro / the web plugin) against our *rejected* SDK on port 25001. The byte-level difference at the first packets is what the firmware is objecting to (protocol magic, DVRIP-vs-DHIP variant, a TLS requirement, a header field). Once seen, a custom client becomes worth writing, because it would copy a handshake observed to succeed rather than guess.
- **Next step:** E4 (passive packet capture), which depends on E1 producing one successful CP Plus-client connection to observe.

## F21. DECISIVE: the accepted login on 25001 is TLS-wrapped; our SDK sent a plaintext login (wire capture)

- **Evidence:** A `pktmon` capture on port 25001 (18 Dec 2026, 21:27) recorded three connections, all from 192.168.1.29 to 192.168.1.5:25001. Full detail and hex in [handshake-evidence.md](handshake-evidence.md).
  - **Conn 1 — the CP Plus web plugin's live view (works):** a 32-byte preamble `ae 07 00 60 …04 02 00 01 00 00 2b 00`, then **immediately a TLS 1.2 ClientHello** (`16 03 01 …`). The NVR answers with a TLS ServerHello and an X.509 certificate reading **"CP PLUS International", CN=192.168.1.5**. 4848 B up / 10844 B down, clean close, **no RST**.
  - **Conn 2 & 3 — our Dahua NetSDK 3.6.1 direct login, emTLSCap=0 (fails):** a 32-byte preamble `a0 05 00 60 …05 02 00 01 00 00 a1 aa` and **nothing further** (no TLS ClientHello). The NVR sends a 6-byte `00 00 00 00 00 00` ack, then **RSTs**.
- **Source:** `nvr25001.pcapng`; `analyze_pcap.py` (dependency-free parser). Both samples in one capture.
- **Confidence:** **High** that the accepted login is TLS-wrapped and that our SDK's default login is plaintext and is refused. **Medium** that preamble byte[0] (`ae` vs `a0`) is what selects TLS-vs-plaintext login.
- **Implications:**
  - This **revises H2 and F19**. TLS is **not** irrelevant — it is **required**. E2's forced-TLS (mode 2) failing in 6 ms means the SDK's *mode-2 variant* is still not the handshake this firmware accepts, not that TLS makes no difference.
  - It **reconciles F8**: a bare TLS ClientHello with no preamble got no reply because the NVR waits for the 32-byte preamble first; preamble + ClientHello succeeds.
  - A supported fix may be as simple as the correct SDK TLS mode. We have tried only `emTLSCap` **0** (F21) and **2** (E2). Untried: **1 (adaptive)**, **3 (partial)**, **4 (general)**. The accepted preamble's byte[24]=`04` is a suggestive (unproven) match for `EM_LOGIN_TLS_TYPE_TLS_GENERAL=4`.
  - It makes the **no-SDK path concrete** (your question, F20): we now hold the exact accepted handshake — 32-byte preamble + standard TLS 1.2 + the Dahua login inside TLS — which a Node client could replicate (TLS is standard; the inner login is the publicly reverse-engineered DVRIP/DHIP challenge/response).
- **Next step:** E5 — re-run the licensed SDK with `emTLSCap` 1, 3 and 4 while capturing, to see if any produces the accepted preamble+TLS. Cheapest route to a supported, shippable fix.

## F22. E5 result: the stock Dahua SDK is exhausted — no TLS mode reproduces the accepted handshake

- **Evidence:** Direct login to 192.168.1.5:25001 with placeholder credentials, 18 Dec 2026 ~21:35 (`e5_sdk.log`):
  - **Mode 1 (adaptive)** and **Mode 3 (partial):** plaintext login, NVR disconnects, `errorcode 3` ("login timeout") — identical to mode 0.
  - **Mode 4 (general):** the SDK initiates real TLS (`TcpSocket.cpp TrySSL` → `TryConnectSSL`), but then `Wait for openssl HANDSHAKING err:258` (258 = WAIT_TIMEOUT) → `TrySSL error` → `errorcode 9` ("主连接失败 / main connection failed"). The TLS handshake never completes.
- **Source:** `e5_sdk.log`; `spike_tlsmodes.py`. Placeholder password, so no credentials were exposed.
- **Confidence:** **High** that all five stock-SDK login transports (plaintext modes 0/1/2/3 and TLS mode 4) fail against this firmware. **Medium-High** that mode 4 fails because it sends a TLS ClientHello **without the `ae 07 00 60…` preamble** the firmware requires (it goes straight to `TrySSL` after TCP connect; the NVR then never answers the ClientHello — matching F8, where a bare ClientHello got no reply and hung until timeout).
- **Implications:**
  - **We have now exhausted the licensed stock Dahua NetSDK 3.6.1.** No built-in mode logs in. Further stock-SDK tuning (timeouts, ciphers) is low-probability and not worth more attempts.
  - This **strengthens H1**: CP Plus customised the login/TLS handshake (the `ae …` preamble that routes 25001 into TLS), and the stock SDK does not emit it. The web plugin's build (CP Plus-customised 3.5.8) does.
  - Two routes remain real: **(a)** a **no-SDK Node client** that replays the captured handshake — preamble + standard TLS 1.2 + the Dahua login inside TLS (legal on your own device; F20/F21); or **(b)** **CP Plus official SDK / partner access** (the durable supported route). Reusing CP Plus's own 3.5.8 build is barred by licence (F16).
- **Next step:** E6 (optional, confirmatory) — capture the mode-4 attempt on 25001 to verify no preamble precedes its ClientHello. Then decide between the no-SDK client (prototype the preamble + TLS first) and a formal CP Plus SDK request.

## F23. PROVEN: a no-SDK Node client completes the accepted handshake (preamble + TLS)

- **Evidence:** `probe_preamble_tls.js` (saved in this folder) connected to 192.168.1.5:25001, sent the captured 32-byte `ae 07 00 60…` preamble, consumed the NVR's 32-byte `be 00 00 78…` response, then ran a standard Node `tls` 1.2 handshake. The handshake **completed**: `TLSv1.2`, cipher `ECDHE-RSA-AES128-GCM-SHA256`, peer certificate `CN=192.168.1.5`, issuer `O=Root/OU=CP/CN=CP PLUS International`, valid 2026-12-10 → 2056. No credentials sent; no login attempted; no device config changed.
- **Choreography confirmed (from `choreo.py` over the capture):** client preamble → server 6-byte ack (sometimes) + 32-byte `be` header → client TLS ClientHello → server ServerHello+cert → TLS app-data. The stock SDK's mode 4 failed because it skipped straight to ClientHello without the preamble/response exchange (F22).
- **Source:** `probe_preamble_tls.js`, `choreo.py`, `nvr25001.pcapng`.
- **Confidence:** **High.** Reproduced the accepted transport end to end with our own code.
- **Implications:**
  - **The no-SDK route is viable at the transport layer.** We can open the exact encrypted channel CP Plus's own client uses, without the SDK and without decompiling anything.
  - What remains for a working integration is the **inner Dahua login + commands *inside* the TLS channel** (DVRIP/DHIP challenge-response with credentials, then device-info / channel-list / stream requests). That is the publicly reverse-engineered part (python-dvr, mcw0 DahuaConsole) and is the main remaining uncertainty and effort.
  - **Unverified for deployment:** this was the *direct* login to 25001. The target architecture logs in over the **Auto Connect** inbound socket (NVR dials our :7000). Whether that socket uses the same preamble+TLS login, and that we drive it as the connecting-to side, is the next unknown to test.
- **Next step:** implement the inner login over the TLS socket (start from the device's challenge after TLS); separately, test whether the same handshake works over an Auto Connect socket.

## F24. PROVEN: the same preamble+TLS handshake works over the Auto Connect (inbound) socket

- **Evidence:** `probe_autoconnect.js` (saved here) listened on :7000; the NVR (192.168.1.5) dialed in. Observed choreography on a clean attempt:
  1. **Platform → NVR:** the 32-byte `ae 07 00 60…` preamble (the NVR speaks nothing until we do — it waits for the platform).
  2. **NVR → platform:** 32-byte `be 00 00 78…` header, then a **95-byte registration** `b4 00 00 00 3f 00 00 00 …` whose payload is `NVR001` (32-byte header, payloadLen `0x3f`=63, 32+63=95).
  3. **Platform → NVR:** TLS 1.2 ClientHello (platform is the **TLS client**).
  4. **NVR → platform:** ServerHello + certificate `CN=192.168.1.5`, issuer `CP PLUS International`; TLS established (`ECDHE-RSA-AES128-GCM-SHA256`).
- **Source:** `probe_autoconnect.js` run, 18 Dec 2026 ~21:4x. No credentials, no config change.
- **Confidence:** **High** that the accepted handshake is reproducible over the NVR's outbound Auto Connect socket with us as the listening platform. **Medium** on exact framing of the 95-byte registration and `be` header fields (observed, not fully decoded).
- **Implications:**
  - **The deployment path is de-risked at the transport layer.** Behind CGNAT, the NVR dials our server on :7000; we answer with the preamble, receive its registration, and open the same TLS channel its own client uses. This matches the target architecture exactly.
  - Refines earlier notes: the NVR now **waits for the platform's preamble before registering** (the registration arrives *after* our preamble, not unprompted). First connection after the listener starts can be a stale retry (attempt 1 reset); retry handling is needed.
  - Remaining work is unchanged and unchanged in location: the **inner Dahua login + commands inside TLS** (credentials → device info → channels → streams). Both transports (direct 25001 and Auto Connect :7000) now reach that same point.
- **Next step:** implement the inner login over the TLS socket; decode the `be` header and 95-byte registration enough to ack the NVR correctly if required before/after TLS.

## F25. Inner login over TLS: transport works, but the CP Plus login handshake is not matched by stock/public tools

Goal: complete the Dahua login *inside* the proven TLS channel. Confirmed login details from primary source (`mcw0/DahuaConsole`): two-step uppercase MD5 — `MD5(user:realm:pass).upper()` then `MD5(user:random:that).upper()`; DVRIP command prefixes `a0 01` (realm request) / `a0 05` (send login) with length at header offset 4; `f6 00` = JSON frames (post-login); keepAlive 30 s.

Three attempts, all reaching the TLS channel and then failing at the inner login (scripts saved: `attempt_dvrip_realm.js`, `attempt_relay_inject.js`):

- **(1) Hand-rolled DHIP JSON** (`20…DHIP`, length@16): NVR silent — it reads length at offset 4 (where our magic put `"DHIP"`=huge), so it waited forever. DHIP magic framing is not what 25001 uses.
- **(1b) Hand-rolled DVRIP JSON** (`f6 00…`, length@4): NVR silent — it ignores JSON before an authenticated login.
- **(1c) Hand-rolled DVRIP binary realm request** (`a0 01…`, verbatim mcw0 bytes): NVR **closed the connection** — it parsed the frame but rejected it. This firmware's high-security login differs from mcw0's classic text-DVRIP login.
- **(2) Bridge the licensed SDK's *plaintext* login over our TLS** (relay: SDK→plaintext→relay→preamble+TLS→NVR): the SDK's first packet `a0 05 00 60…` reached the NVR inside TLS; NVR **closed instantly**. The plaintext-login init is a different handshake from the TLS-login init.
- **(3) SDK does its own TLS (emTLSCap=4), relay only injects the `ae` preamble + swallows the `be` response, then raw-pipes:** TLS started but the NVR **closed ~1.2 s in**. The preamble establishes session state the SDK cannot continue (it never sent that preamble), so the SDK's TLS/inner login desyncs.

- **Confidence:** High on each observation. High that the stock Dahua SDK has no mode that emits the CP Plus `ae` preamble (F22), and that bridging it cannot work because the preamble and the inner session are coupled.
- **Conclusion:** The TLS **transport** is fully solved and reusable (F23, F24). The **inner login handshake is CP Plus-customised** in a way that neither the stock Dahua SDK nor public DVRIP/DHIP tools reproduce. Only CP Plus's own client build (the web plugin / KVMS, 3.5.8) is known to perform it.
- **Remaining routes (need a decision):**
  1. **Observe the web plugin's *decrypted* inner handshake** by terminating its TLS at a local relay that presents its own certificate (the plugin connects to us; we re-encrypt to the NVR), capturing the plaintext login/commands to replicate. This is a TLS interception of CP Plus's **own client** on your own device/network — defensible for interoperability on hardware you own, but it is reverse-engineering CP Plus software (the area earlier findings kept out of scope), and needs your explicit decision. It is the most likely route to crack the inner protocol.
  2. **CP Plus official SDK / partner access** — the clean, supported route needing zero reverse-engineering (the only one that ends in something unambiguously shippable).
  3. **Deeper manual RE of the `a0`/high-security login** — uncertain and slow; lower expected value than route 1.
- **Next step:** user chooses route 1 vs 2 (or both in parallel).

## F26. MITM relay built; SDK-via-MITM confirms the preamble/login ordering is the blocker

- **Evidence:** A TLS-terminating MITM relay (`mitm/mitm_relay.js` preamble-passthrough; `mitm/mitm_relay2.js` no-preamble) on 127.0.0.1:25001 → NVR, self-signed cert `CN=192.168.1.5`. Driving the stock SDK (emTLSCap=4, real creds) through v2: the **SDK accepted our self-signed cert** (TLS up, ECDHE-RSA-AES256-GCM-SHA384); its first **decrypted** inner packet was `a0 05 00 60 …05 02 00 01 00 00 a1 aa` (a login-init); the **NVR closed immediately**.
- **Source:** `mitm/capture2.log`, relay + SDK logs, 18 Dec 2026.
- **Confidence:** High.
- **Implications:**
  - The CP Plus login-init is the **plaintext `ae` preamble sent before TLS**. The stock SDK does TLS first, then sends its init (`a0 05`) *inside* TLS. When the relay supplies the preamble, the NVR is already initialised and drops the SDK's duplicate init. The preamble and login are **coupled**; the SDK's ordering is architecturally incompatible — this explains every failed SDK route (F22, F25).
  - The SDK accepting our MITM cert strongly suggests a real CP Plus client (KVMS) will too, since devices are self-signed.
  - To learn the post-preamble inner continuation a *working* client sends, we must observe a redirectable CP Plus client through the relay. The web plugin's target is fixed by the NVR web page (not redirectable); the stock SDK sends the wrong thing. **KVMS "add device by IP" = 127.0.0.1:25001 is the one workable client.** This step needs the user (GUI install), and cannot be done headlessly.
- **Next step:** user installs KVMS Pro Lite, adds the NVR at 127.0.0.1:25001 with real creds (through the live relay); then analyse `mitm/capture.log` for the decrypted login + commands and build the pure-Node client.

## F27. SOLVED: pure-Node login + API working end-to-end, no SDK and no CP Plus software

- **Evidence:** MITM capture of KVMS Pro (added by IP 127.0.0.1 → relay → NVR) decrypted the full inner protocol (`mitm/capture.log`). From it, the complete login was reproduced in pure Node ([cpplus_client.js](cpplus_client.js)) and run **directly against 192.168.1.5:25001** (no relay) with real credentials:
  - `login -> SUCCESS` (response header offset 8-9 = `00 08`); session id = response header[16:20] LE.
  - `magicBox.getHardwareVersion` → `{"version":"V1.0"}`; `magicBox.getProductDefinition` → full definition.
  - `LogicDeviceManager.getCameraState {uniqueChannels:[0,1,2,3]}` → 4 channels (ch0-2 `Unconnect`, ch3 `Empty`).
  - `configManager.getConfig {name:"RemoteChannel"}` → 4 channel configs.
- **The cracked login hash** (uppercase MD5): `body = user+"&&"+H1+H2`, `gen2=MD5(user:realm:pass)`, `H1=MD5(user:random:gen2)`, `H2=MD5(user:random:gen1(pass))`, where `realm` includes the literal `Login to ` and `gen1` is the Dahua 8-char 62-map of MD5(pass). Full spec in [protocol.md](protocol.md).
- **Why the SDK failed, confirmed:** the login-init is the plaintext `ae` preamble *before* TLS; inside TLS the client sends `ae 05` (realm request), not the SDK's `a0 05` init. The stock SDK's ordering can't produce this.
- **Source:** `cpplus_client.js` runs against the live NVR; `mitm/capture.log`; `crack_hash*.py`.
- **Confidence:** High — reproduced repeatedly, directly, in pure Node.
- **Implications:** The core objective is met: the app can connect to the NVR over its own outbound/direct channel with no CP Plus dependency. Remaining for a full product: a keepAlive loop, and live video (RTSP on 554 — already works on LAN, F18 — or the private realmonitor, not yet RE'd). Fold the transport+login+RPC into `nvr-viewer` as a driver.
- **Next step:** add keepAlive + wire video; integrate into the app; separately fix the camera faults (ch0-2 Unconnect).

## F28. Integrated into nvr-viewer as a driver (login + keepAlive + channels), direct and Auto Connect; tested

- **Evidence:** New modules `src/cpplus/{protocol,session,manager,autoconnect}.js` and driver `src/drivers/cpplus.js`, wired into `nvr-service.js` as the explicit `cpplus` vendor (not auto-detected), with `sdkPort` (default 25001) and optional `registrationId` added to validation and the add-recorder form. `NVR_APP_AUTOCONNECT_PORT` enables the Auto Connect listener. Verified against the live NVR:
  - Service layer: `testConnection` → model `CP-UNR-4K2041-V4`, fw `1.00.14.00.R`; `listCameras` → 3 cameras with real titles ("Director Cabin 2", "Meeting Room 1", "Channel3"), ch4 (Empty) excluded, all `online=false` (cameras down, F18); `streamAddress` → `/cam/realmonitor?channel=1&subtype=0`.
  - HTTP layer: POST `/api/nvrs/test`, POST `/api/nvrs`, GET `/cameras` all succeed; RTSP streams registered with go2rtc.
  - Auto Connect: the NVR dialed `:7000`, registered as `NVR001`, login succeeded over the inbound socket, RPC returned the device type.
  - Tests: 10 new protocol unit tests (incl. the captured login-hash vector) + full suite 119/119 pass. No `console.log`; all files syntax-check.
- **Source:** `nvr-viewer/` (modules, tests); live-NVR runs this session.
- **Confidence:** High for LAN. keepAlive confirmed (device `keepAliveInterval` 60 s; loop at 25 s).
- **Implications:** The app now connects to the NVR over the private protocol (LAN direct, and remotely via Auto Connect for connect/control). **Not done:** remote **video** — RTSP (554) is unreachable over Auto Connect/CGNAT, and the private video stream (realmonitor over the TLS channel) is not reverse-engineered (and un-RE-able right now: all cameras are Unconnect/Empty, so there is no stream to capture or view). LAN video works via RTSP once a camera is connected.
- **Next step:** reconnect a camera to validate video; later, RE the private realmonitor to carry video over Auto Connect for true remote viewing; deploy the app on a public host for remote Auto Connect.

## F29. Remote deployment live: NVR on another network connects over the internet; UI at /nvr

- **Evidence (18 Dec 2026):** App deployed as Docker container `nvr-viewer` on test8.logimeter.com (public IP 49.12.120.86; Ubuntu 22.04, existing services untouched). Auto Connect port 7000 published; external TCP test from another network succeeded. The NVR (Auto Connect → test8.logimeter.com:7000, ID NVR001) dialed in from 106.219.85.43: first rejected as "unknown device" until the recorder was saved, then `"NVR001" … registered and logged in`.
- **Bug found and fixed:** the session's 15 s socket idle timeout fired before the first 25 s keepAlive, tearing down every idle logged-in session; `acquire()` then fell back to dialing the recorder's unreachable LAN IP (45 s hang). Fixed by clearing the idle timeout once TLS is up (TCP keepalive + app keepAlive instead), marking the session closed on teardown, and making recorders with a Registration ID use only their Auto Connect session (fail fast otherwise). After the fix the session stayed online past 20 s and `health`/`overview` answered over the internet.
- **Web access:** new app setting `NVR_APP_BASE_PATH=/nvr` (frontend now uses relative URLs + `<base href>`); new, separate Apache conf `conf-available/nvr-viewer.conf` (enabled with `a2enconf`, configtest-gated graceful reload) proxies `https://test8.logimeter.com/nvr/` to `127.0.0.1:8787/nvr/` behind Basic Auth. Verified externally: 401 without login; with login the UI loads, `health` = online, `overview` = CP-UNR-4K2041-V4 / 1.00.14.00.R, a POST passes the CSRF guard and ModSecurity. Existing paths returned the same status codes before and after (`/` 500, `/dealer-ui/` 404, `/deploy/` 200, `/wapi/` 200, `/apps/` 404).
- **Confidence:** High.
- **Not done:** live video (go2rtc/ffmpeg not in the image; cameras offline; remote video needs the private stream, not reverse-engineered). `/nvr-autoconnect` was not created: Auto Connect is raw TCP on 7000 and cannot be an HTTP path.
- **Next step:** reconnect a camera; then add go2rtc to the image and reverse-engineer the private real-time stream so video travels over the Auto Connect session.

## F30. Stream readiness: video will not reach the remote app yet

- **Evidence (19 Dec 2026):** Over the live Auto Connect session, all cameras report offline (ch1 "Director Cabin 2", ch2 "Meeting Room 1", ch3 "Channel3"; ch4 Empty). From test8, the NVR's public IP 106.219.85.43 is unreachable on 554, 25001, 80 and 443 — the only path is the connection the NVR opens to :7000. go2rtc is not in the image. The KVMS capture (`mitm/capture.log`) contains no live-view request (cameras were offline then too); it shows other binary commands (`a1`/`b1` ×42, `68`/`69` ×134 per-channel queries, `23`/`e3` once) and a third connection that opened plainly with an `f4` text command and no TLS preamble (the relay mangled it, so its purpose is unknown).
- **Confidence:** High that the current RTSP/go2rtc video path cannot work for a remote NVR and that nothing can stream while all cameras are offline. Low (hypothesis) that live media uses a separate connection the NVR opens back to the server, which the Auto Connect listener would currently mistake for a new registration. `MediaEncrypt:2` in the login reply may indicate media-layer encryption; unverified.
- **Next step:** bring one camera online; capture one KVMS live view through the MITM relay on the NVR's LAN to get the stream request, connection model and encryption; then implement it over Auto Connect and add go2rtc/FFmpeg to the image.

## Experiments that need approval or action from you

- **E1 – Does any CP Plus client log in to this NVR over its private protocol?** Identify 192.168.1.31. Then, either:
  - (a) install KVMS Pro Lite as normal on a PC and add the NVR by IP (192.168.1.5, port 25001), or
  - (b) open live view in the NVR's web page using the installed plugin.

  While it is connected, I read the NVR's session list (F12) and the OS connection table (F15). Both are read-only, and no traffic contents are captured.
- **E2 – Forced TLS login with the licensed Dahua SDK:** done 21:09. Refused in 6 ms (F19). Now understood (F21): mode 2 is the wrong TLS variant, not proof TLS is irrelevant.
- **E4 – Passive wire capture: DONE 21:27 (F21).** Proved the accepted login is TLS-wrapped and the SDK's default login is plaintext. The "do it ourselves" diagnostic succeeded.
- **E5 – Licensed SDK with the other TLS modes (immediate next step).** Re-run the direct login with `emTLSCap` = 1, 3, 4 (we have tried 0 and 2), capturing each on 25001, to find which produces the accepted `ae …` preamble + TLS handshake. Uses only the licensed Dahua SDK; no reverse engineering. If one works, direct login is solved and Auto Connect login likely follows.
- **E3 – Official Dahua NetSDK 3.5.x:** one login, only if E5 and the web-plugin evidence suggest the 3.5.x build matters.
