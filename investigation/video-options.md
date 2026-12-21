# CP Plus live video when the recorder only dials out: options and recommendation

Date: 21 Dec 2026. Device: CP-UNR-4K2041-V4 (DHI-NVR2108HS-4KS3), firmware 1.00.14.00.R.
Builds on `video-plan.md` §10 (E-V2 results) and `findings.md` F10.

**No device interaction for this document.** The coordinator first limited reads, then paused all contact with the recorder for a load test. Everything new here comes from public sources, the licensed Dahua NetSDK package already in `nvr-viewer/vendor/dahua-netsdk/`, and files already captured in `investigation/`. The reads still wanted are listed in §6 as **pending reads**.

## 1. What the NVR expects (summary of the evidence)

In the Dahua family, an auto-registered device (CP Plus calls it "Auto Connect") delivers live video by opening **extra outbound TCP connections ("sub-links") back to the platform**. Media never shares the registration socket. The platform does not connect to the device.

- **Dahua DSS Pro port list V8.7.0.** The only device-facing ports for auto-registered devices are:
  - 9500, ARS ("the port for the device to auto register on the platform");
  - **9399, BSMS: "The port for the device to register sub-link on the platform (TCP)"**;
  - 9005, redirection.
  
  Live view to clients then goes out through MTS 9100/9102 (RTSP). So devices behind NAT send their media into the platform on sub-links they open themselves. Source: `DSS-Professional-Port-List_V8.7.0.pdf`, auto-registration rows ([janexint.com.pl mirror](https://janexint.com.pl/files/987/DSS-Professional-Port-List_V8.7.0.pdf)).
- **Dahua DSS Pro port list V8.1.1.** For auto registration it lists only 9005 and 9500 (ARS, "Dahua second generation protocol"). 9399 is listed there as "File Download, private protocol by Dahua", also a device→platform connection. So in older DSS the media sub-links most likely also went to the registration port ([msu.ac.th mirror](https://dsdi.msu.ac.th/data/articles/programming/cctv/dahua/DSS-Professional_PortList_V8.1.1_20220812.pdf), p.1).
- **A Dahua NVR used as the platform for an auto-registered camera** needs only its registration port (7000) forwarded, and live view still works ([IC Plus KB: "Dahua – how to add a camera to an NVR using auto registration"](https://knowledge.ic.plus/dahua-how-to-add-a-camera-to-an-nvr-using-auto-registration)). With only that port open, media can only arrive on connections the camera opens to that same port.
- **The CP Plus NVR manual, §2.14.10 Auto Connect:** "register the Device into the specified proxy server which acts as the transit". The only fields are Server IP, Port and Sub Service ID ([CP Plus NVR User Manual 2.0.1](https://cpplusworld.com/orange-series/img/User_Manual_NVR.pdf), p.171–172). The device is given no separate media address, so it must reuse the registration server, or be told an address over the control session.
- **Dahua NetSDK 3.6.1 (licensed package, `bridge/.venv/.../NetSDK/`):**
  - Auto-register is its own login mode: `EM_LOGIN_SPAC_CAP_TYPE.SERVER_CONN = 2`, "主动注册的登入" (`SDK_Enum.py`), and it has its own TLS options (`emTLSCap`, `SDK_Struct.py`).
  - `NET_PARAM.nGetConnInfoTime` is the "timeout for getting sub-connection info", and `nSubConnectSpaceTime` / `nsubDisconnetTime` are also sub-connection settings (`SDK_Struct.py`).
  - `CLIENT_ListenServer` + `fServiceCallBack` (`EM_AUTOREGISTER_TYPE.SERIAL_RETURN = 1`) receive the registration (`NetSDK.py` l.2802, `SDK_Callback.py` l.180–193).
  - So the stock SDK supports live view (`CLIENT_RealPlayEx`) on a SERVER_CONN login, with sub-connections.
- **Our own observations (video-plan §10)** fit this picture:
  - Over Auto Connect, `AddObject …ControlConnection.Passive` returns a ConnectionID with `IP:0.0.0.0 Port:0`. That is the "sub-connection info".
  - The recorder will not carry media on the registration socket.
  - It never dialled back on its own.
  - The registration frame is a `b4` with info type 7 (header[8]=7) carrying `NVR001` (`scratch-video/ac-conn1.bin`).
  - The CP Plus SDK in KVMS exports `CLIENT_SetAutoConnectServerInfo` (F14, export name only). That suggests the CP Plus platform tells the device a server address for something "auto connect".

**Conclusion:**
- What is missing is not the transport. It is the **one platform→device request that tells the recorder to open a media sub-link** to the platform, and possibly the login flavour (SERVER_CONN) that makes that request valid.
- The recorder never dialled back on any of our commands. That fits the idea that we have not yet sent the request a real Dahua platform sends.
- **No public source documents the exact message.** Searched: GitHub (huyin324/Dahua_NVR_Simulator, mcw0/DahuaConsole, r4bit999/dvrip-analysis, arthar360/TaniDVR), Dahua NetSDK manuals, DSS docs and the web. CSDN pages that might discuss it are blocked to us (HTTP 521/403).
  - The simulator's "主动注册" module is openly a made-up envelope (`src/dahua_register.py` header: "闭源私有…尽力实现"). It is not evidence.

## 2. Ranked mechanisms

### Rank 1: Native Dahua auto-register sub-link (the recorder dials media back to test8). RECOMMENDED

- **Evidence this firmware supports it:**
  - Auto Connect exists and works (F24, F29).
  - Passive returns a ConnectionID over Auto Connect (§10.2).
  - Dahua's own platform and NVR-as-platform designs use device-initiated sub-links (§1).
  - The trigger itself is **unobserved**.
- **Media flow:** NVR → test8:7000 (or a second port) on a new TCP connection. It identifies itself by session and ConnectionID, then sends `bc`/CPAV frames → `src/cpplus/media.js` demux → go2rtc (existing P1 path).
- **Server side:**
  - Our own Node listener (`autoconnect.js`) learns to classify inbound sockets (§4 of video-plan) and to match a pending ConnectionID.
  - No new third-party component. Licence: our code.
- **Effort:** 1–2 sessions once the trigger is known (P2). Finding the trigger costs 1 session (E-V4 below), plus 1 approved device step.
- **Reliability:** High once known. It is the vendor's own NAT path, needs one outbound port, and the recorder already redials.
- **Security:**
  - The control session is TLS.
  - The sub-link may be plaintext, as KVMS uses on the LAN. It needs preamble+TLS on the sub-link (proven on the LAN) or RPAC-128 before going live on the internet.
- **Recorder settings:** none new. At the end, **restore Auto Connect to `test8.logimeter.com:7000`** (it points at this PC since 07:18 UTC; backup `backup-RegisterServer-2026-12-21T07-15-43-449Z.json`).

### Rank 2: InstaOn (CP Plus P2P cloud, T2UServer) through a dh-p2p-style tunnel

- **Evidence:**
  - The config has `T2UServer` → `instaonserver.com` (F10).
  - The manual has Network → INSTAON (§2.14.11).
  - [khoanguyen-3fc/dh-p2p](https://github.com/khoanguyen-3fc/dh-p2p) (MIT; Rust and Python) tunnels TCP (e.g. RTSP 554) to a device by serial number, through **Easy4IP** or Amcrest clouds.
  - Whether CP Plus's T2U/InstaOn cloud speaks the same protocol is **unknown**. The name and server differ.
- **Media flow:** test8 → InstaOn cloud (UDP hole-punch or relay) → NVR:554 RTSP (or :25001) → go2rtc.
- **Server side:** a dh-p2p port (MIT) adapted to InstaOn, plus go2rtc.
- **Effort:** 2–4 sessions, high uncertainty.
- **Reliability:** Medium–low. It depends on a third-party cloud with no SLA, relay time limits and UDP traversal.
- **Security and terms:**
  - Our traffic would go through CP Plus's cloud without an agreement. That is a terms-of-service and legal question for the user.
  - The cloud also learns about the session.
- **Recorder settings:** enable INSTAON if it is off (user approval).

### Rank 3: RTMP push. Not available on this firmware

- **Evidence against:**
  - `configManager.cgi?name=RTMP` returns HTTP 400 (F10).
  - The CP Plus NVR manual's Network chapter has TCP/IP, Port, PPPoE, DDNS, UPnP, Email, SNMP, Multicast, Alarm Centre, Auto Connect, INSTAON, Mobile App, 802.1X, and **no RTMP or Platform Access page** (manual TOC §2.14.1–2.14.13).
  - RTMP appears on Dahua *cameras* under Network → Platform Access → RTMP ([Teleport guide](https://help.teleport.io/en/articles/13149513-setup-rtmp-on-dahua-cameras)), not on this NVR.
- **If a firmware update ever adds it,** it becomes the easiest option: MediaMTX (MIT) or ZLMediaKit (MIT) on test8, about 0.5 session.

### Rank 4: GB/T 28181. Not available on this firmware

- **Evidence against:**
  - `VSP_GB28181` and `VSP_SIP` return 400 (F10).
  - There is no platform-access menu in the CP Plus manual.
  - GB28181 is a China-market feature of Dahua firmware.
  - Oddity: `VSP_GB28181_CLIENT` exists with only 3 fields (F10). It is probably a stub, and there is no UI for it.
- **The server side would be** ZLMediaKit (MIT) + wvp-GB28181-pro (MIT).
- **Do not pursue** unless the web UI (pending read P-2) unexpectedly shows a GB28181 page.

### Rank 5: ONVIF / RTSP pull. Not usable remotely

ONVIF and RTSP work on the LAN (F18), but they need inbound reachability. The only ways to get that are a port forward or an on-site relay box, and the user has rejected both. Keep them as the fallback if Rank 1 fails.

## 3. Recommendation

Build **Rank 1** (native sub-link). It is the vendor's designed NAT path, needs no third-party cloud, adds no new server component, and reuses the P1 media code. The only blocker is learning the exact trigger, and that should be **observed from a real Dahua client, not guessed**.

> **Update (21 Dec, 08:15 UTC): E-V4 has been run and found the trigger. See §8.** The plan below is kept for the record.

## 4. The least-risky next experiment: E-V4, a "stock SDK against a simulated recorder" (zero contact with the recorder)

Have the licensed Dahua NetSDK 3.6.1 act as the auto-register *platform* against a **fake recorder that we write and run on this PC**. Then log every byte the SDK sends when it logs in with `SERVER_CONN` and calls `CLIENT_RealPlayEx`. That shows what a genuine Dahua platform sends to an auto-registered device to get video: the login header flags, the post-login requests, and the sub-link request. The real recorder is never involved.

1. **SDK side** (Python, `bridge/.venv`):
   - `CLIENT_Init`, `CLIENT_LogOpen` (SDK debug log), `CLIENT_ListenServer("127.0.0.1", 9500, …)`.
   - In the callback on `SERIAL_RETURN`, call `CLIENT_LoginWithHighLevelSecurity` with `emSpecCap = SERVER_CONN` and the IP and port from the callback.
   - Then `CLIENT_RealPlayEx(login, 0, None, 0)`, wait 15 s, `CLIENT_StopRealPlayEx`, `CLIENT_Logout`.
2. **Fake recorder** (Node, plaintext, no TLS, since the SDK default is `NO_TLS`):
   - Dial 127.0.0.1:9500 and send the **captured** `b4` registration frame (`scratch-video/ac-conn1.bin`).
   - Answer the SDK's realm and login with the documented Dahua reply layout:
     - success `00 08` at header bytes 8–9 and a made-up session id;
     - the format is in TaniDVR `hlp_login` (GPL-3: read, don't copy) and mcw0/DahuaConsole `net.py` (MIT).
   - Answer later requests with the matching **captured** replies from our own recorder (`mitm/captures/2026-12-21T06-37-49-345Z/`). Leave unknown requests unanswered.
   - Log every frame: the full header, and the payload with hashes masked.
3. **Read the result:**
   - the SDK's SERVER_CONN login header, compared with the KVMS direct login (`05 02 00 08 00 00 2b 00`);
   - the request it sends on RealPlay (a ControlConnection variant, a binary `f1`/other command, or an f6 RPC);
   - any address and port it includes;
   - what it then waits for on its listen port (the SDK log should say).
   
   If it sends `AddObject …Passive`, answer with the captured reply format and watch whether it then expects an inbound sub-link, and what that sub-link must say first.
4. **Cost and risk:**
   - About 1 session.
   - **No recorder contact, no recorder setting change, no test8 change, no logins.**
   - It only drives software we already hold a licence for, and observes its traffic, as was done with KVMS. Nothing is decompiled.

**Then E-V5 (needs approval, once the device is free).** Send to the real recorder over the existing Auto Connect session the **one sequence the SDK produced**, and nothing else:
- one channel, sub stream, 10 s;
- with the listener ready to accept a dial-back on :7000;
- logging NVR uptime before and after;
- no other load running.

If the recorder answers `Error`, stop. Do not try variants. Then fall back to E-V3-style ground truth: a CP Plus IPC auto-registering to the NVR as platform, captured through `mitm/rrelay.mjs`. That needs approval for camera and NVR remote-device changes.

## 5. Approvals needed

| Step | Approval |
|---|---|
| E-V4 | Run the licensed Dahua NetSDK locally against our own fake device. The user should confirm the Dahua SDK licence allows this use. No device or test8 approval. |
| E-V5 | One SDK-derived sequence against the recorder over Auto Connect (device contact; after the load test releases it). |
| Rollout | Deploy to test8; restore Auto Connect to `test8.logimeter.com:7000` (recorder setting). |
| Rank 2 (only if Rank 1 fails) | Decide on using CP Plus's InstaOn cloud (terms); enable INSTAON on the recorder. |

## 6. Pending reads (not done: device paused)

The rules apply: browse the web UI read-only, change and save nothing, use your own tab, and delete screenshots afterwards.

- **P-1.** Web UI → Network menu list: confirm the presence or absence of RTMP, Platform Access, GB28181/SIP, P2P/INSTAON, Register/Auto Connect. This confirms §2 Rank 3/4 on the actual firmware; F10 already gives 400s through CGI.
- **P-2.** Web UI → Network → INSTAON / P2P page: is it enabled, its status, and the server shown (for Rank 2).
- **P-3.** Web UI → Network → Auto Connect / Register page: any fields beyond Server, Port and ID, such as a media or sub-link port or a protocol choice. Any extra field would directly answer §1.
- No further `getConfig` reads are needed: F10 already read RTMP, Onvif, OnvifUplink, VSP_SIP, VSP_GB28181 and VSP_GB28181_CLIENT.

## 7. Sources and licences

| Source | Used for | Licence |
|---|---|---|
| Dahua DSS Pro Port List V8.7.0 / V8.1.1 (PDF mirrors linked above) | the device opens sub-links to the platform | vendor doc |
| IC Plus KB, Dahua auto registration to an NVR | only the registration port needs forwarding | vendor-partner doc |
| CP Plus NVR User Manual 2.0.1, §2.14 | menu set; Auto Connect = "proxy … transit" | vendor doc |
| Dahua NetSDK 3.6.1 Python package (`SDK_Enum.py`, `SDK_Struct.py`, `SDK_Callback.py`, `NetSDK.py`) | SERVER_CONN login, sub-connection parameters, ListenServer | Dahua SDK licence (licensed copy) |
| huyin324/Dahua_NVR_Simulator (`README`, `src/dahua_register.py`, `src/dahua_netsdk.py`) | direct-mode sub-channel flow; its register module is self-declared guesswork | **no licence**: read only |
| arthar360/TaniDVR `src/hlprotocol.c` | `0xf1` sub-connection bound to the login id; `a4`/`b4` system info; login reply layout | GPL-3.0: read only |
| mcw0/DahuaConsole `net.py` | DVRIP login headers | MIT |
| r4bit999/dvrip-analysis `dvripWireshark.lua` | DVRIP header fields (no command table) | GPL-3.0 |
| khoanguyen-3fc/dh-p2p | Dahua P2P (Easy4IP/Amcrest) TCP tunnel | MIT |
| ZLMediaKit, wvp-GB28181-pro, MediaMTX | server side for GB28181 / RTMP if ever available | MIT (each) |

## 8. E-V4 results (approved; run 21 Dec 2026, 07:58–08:12 UTC; zero contact with the recorder)

**Setup.**
- The licensed Dahua NetSDK 3.6.1 (`dhnetsdk.dll` 3.6.1.92777) ran as the auto-register platform: `CLIENT_ListenServer("127.0.0.1", 17000)`, a login with `SERVER_CONN`, then `CLIENT_RealPlayEx(ch 0, main)`.
- The fake recorder (`ev4/fake_recorder.mjs`) dialled that loopback port. It played the device side with:
  - our captured `b4` registration frame;
  - the documented realm and login reply layout;
  - replies captured from our own NVR (`mitm/captures/2026-12-21T06-37-49-345Z/conn2-n2c.bin`).
- **Isolation:**
  - loopback only, port 17000; nothing listened on 7000 or on a LAN address;
  - the real recorder was never contacted;
  - the SDK used dummy credentials, and the fake accepted any hash.
- We observed the SDK's traffic and its own log only. Nothing was decompiled.
- Files are in `investigation/ev4/`:
  - `sdk_platform.py`, `fake_recorder.mjs`, `run.sh`;
  - logs `fake_*.out`, `sdk_*.out`, `sdklog_*.log`. The key runs are `r3`, `r4`, `c1`, `o24` and `e2e`.

**Result.** The full auto-register live-view flow ran end to end. The SDK accepted the sub-link our fake opened, and **received 1.95 MB of captured CPAV video in 8 s** (225 data callbacks; `sdk_e2e.out`). It then stopped cleanly.

### 8.1 The exact sequence (what a Dahua platform does; "SDK" = platform, "dev" = recorder)

| # | Conn | Dir | Frame | Content (observed) | Source |
|---|---|---|---|---|---|
| 1 | main (dev dials platform) | dev→SDK | `b4` | header[8]=7, payload `NVR001`, **header[24..27]=0** (main registration) | our capture |
| 2 | main | SDK→dev | `a0 05` | realm request, header tail `05 02 00 01 00 00 a1 aa` | SDK |
| 3 | main | SDK→dev | `a0 05` | login `user&&hash`, tail `05 02 00 08 00 00 a1 aa` | SDK |
| 4 | main | both | `a4`/`b4`, `f4`, `f6` | the usual post-login queries (types 1, 7, 2, 26; `Decode.Cfg`; alarm slots; …) | SDK |
| **5** | main | **SDK→dev** | **`f4`** | **`TransactionID:25` `Method:AddObject` `ParameterName:Dahua.Device.Network.RegSubLink.Port` `Use:3` `IP:0.0.0.0` `Port:0` `Token:`** (empty) | **SDK (observed)** |
| 6 | main | dev→SDK | `f4` | `Method:AddObjectResponse`, same ParameterName, `FaultCode:OK`, **`IP`**, **`Port`**, **`ConnectID:<n>`** | the fields the SDK *requires* (below); the real device's wording is not yet observed |
| 7 | **new TCP, dev→platform listen port** | dev→SDK | `b4` | the same registration frame as #1, but **header[24..27] = ConnectID (uint32 LE)** and **header[28] = channel** | SDK log confirms the parse |
| 8 | sub-link | SDK→dev | `f4` | `TransactionID:0` `Method:GetParameterNames` `ParameterName:Dahua.Device.Network.ControlConnection.AckSubChannel` `SessionID:<main session>` `ConnectionID:<n>` `Encrypt:0` (plaintext) | SDK (observed) |
| 9 | sub-link | dev→SDK | `f4` | `Method:GetParameterNamesResponse`, the same fields, `FaultCode:OK` | captured NVR format |
| 10 | main | SDK→dev | `f4` | `Monitor.General` `channel:0` `state:1` `ConnectionID:<n>` `stream:0` `cipher:RPAC-128` `salt:…` | SDK (observed) |
| 11 | sub-link | dev→SDK | `bc` | CPAV/DHAV media (as in direct mode) | accepted by SDK |
| 12 | main | SDK→dev | `f4` | `Monitor.General … state:0 … specifictype:0`, then **`DeleteObject` `ControlConnection.Passive` `ConnectionID:<n>`** | SDK (observed) |
| – | both | SDK→dev | `a1` | keepalive about every 1 s on both; answered `b1` | SDK |

What the SDK's own log says about steps 6–9 (`sdklog_*.log`):
- **Without IP:** "SetupSession IP = null".
- **Without `ConnectID`** ("ConnectionID" is not accepted): "SetupSession ConnectionID = null".
- **With both:** `FindSubSocket … connetID 777001` waits 1.5 s for the device's sub-link.
- **On our `b4` with the ID at bytes 24–27:** "get pRegSubSocket … nConnectID 777001 Chn:0", then "find socket connectID is 777001".
- **Then it sends AckSubChannel and waits for the ack:** "wait for ack subsocket failed" until our fake answered it.
- **Channel field:** with the ID written at offset 28, the log read "Chn:41" = 0x29, the low byte at offset 28. So the channel is at byte 28.

**What this tells us about the CP Plus:**
- **`AddObject …RegSubLink.Port` is the sub-link trigger.** It is a different object from `ControlConnection.Passive`. Passive means "the client connects to me", so the recorder never dialled for it. That explains every non-result in video-plan §10.3.
- **The device chooses the ConnectID,** in its AddObject reply. `IP:0.0.0.0` / `Port:0` in the request almost certainly mean "dial the server you are registered to", here 192.168.1.35:7000, and on test8 test8:7000. (Inference.)
- **The sub-link announces itself with the registration `b4`, with a non-zero ConnectID at header bytes 24–27.** This is the classification rule our listener was missing:
  - `b4` with [24..27]=0 → main registration;
  - `b4` with [24..27]≠0 → sub-link for that ConnectID.
- **From then on the sub-link is exactly the direct-mode sub-connection we already implement** (AckSubChannel → Monitor.General → `bc` frames). P1 code is reused unchanged.
- **SERVER_CONN changes nothing in the login bytes:** the realm and login headers are identical to a direct stock login. Our existing CP Plus Auto Connect login stays as it is. The CP Plus-specific parts remain the preamble+TLS on the main socket and the `ae` vs `a0` header.
- **Our own NVR already advertises the capability.** Its `b4` type-26 capability string, captured from the KVMS session, includes `AutoRegister:1:Login`, `DynamicReg:1:Allow0` and `DynamicMultiConnecting:1:…`.
- **`Use:3` and `Token` are not decoded.**
  - `Use:3` is what the SDK sends for real-time monitoring.
  - `Token` was empty in the request, and the SDK ignored a token in our reply. DSS probably uses it on its dedicated sub-link port 9399.

### 8.2 E-V5: the minimal message for the real recorder (NOT run; needs separate approval after the load test)

**Preconditions:**
- the load test has finished;
- the recorder is idle, with tries left ≥3 at login;
- NVR uptime logged;
- the Auto Connect session on 192.168.1.35:7000 is logged in as in §10.2;
- the lab listener on :7000 can accept a second inbound connection without treating it as a new registration.

**The one message, on the logged-in Auto Connect TLS session:** an `f4` frame. The header has byte 0 = `0xf4` and the payload length as uint32 LE at offset 4; all other header bytes are zero. The payload:

```
TransactionID:<next>\r\n
Method:AddObject\r\n
ParameterName:Dahua.Device.Network.RegSubLink.Port\r\n
Use:3\r\n
IP:0.0.0.0\r\n
Port:0\r\n
Token:\r\n
\r\n
```

Field meanings:
- **`TransactionID`** — matches the reply.
- **`Method` / `ParameterName`** — create a registered sub-link.
- **`Use:3`** — the value Dahua's SDK uses for live view.
- **`IP` / `Port` 0** — no explicit target, so the recorder uses its registration server.
- **`Token`** — empty, as the SDK sends it.

The bytes are exactly what Dahua's own SDK sent (fake log `fake_r3.out` l.111).

**What we expect back:**
1. `AddObjectResponse` with `FaultCode:OK`, `IP`, `Port` and a `ConnectID`.
2. Within about 1.5 s, a new TCP connection from 192.168.1.5 to our :7000. Its first frame should be `b4` type 7 `NVR001` with **header[24..27] = that ConnectID**.
   - The NVR may instead wait for the platform first, as it does on registration dials. So wait up to 2 s without sending anything, and log the first 64 bytes.

**Only if steps 1–2 happen, finish exactly the observed flow:**
- on the sub-link: plaintext `AckSubChannel` with SessionID, `ConnectionID:<ConnectID>` and `Encrypt:0`; expect `FaultCode:OK`;
- on main: `Monitor.General` `channel:0` `state:1` `ConnectionID:<ConnectID>` `stream:1` (sub stream);
- count `bc` bytes for 10 s;
- then `state:0`, `DeleteObject ControlConnection.Passive ConnectionID:<ConnectID>`, and logout.

**Stop conditions.** Stop, log out cleanly and do not try variants if any of these happens:
- the reply is not `FaultCode:OK`, or there is no reply within 5 s;
- no dial-back arrives within 5 s;
- the dial-back's first frame is not a `b4` carrying the ConnectID, for example if it expects preamble+TLS first. Record it and stop.
- the AckSubChannel answer is not OK;
- the main session drops;
- there are no `bc` bytes within 5 s of `Monitor.General`.

**Other rules:**
- One attempt only.
- Re-read NVR uptime afterwards; a reset means stop all work and report.
- The recorder setting is unchanged; the RegisterServer is still pointing at this PC.

**If E-V5 works, P2 becomes small:**
- `autoconnect.js` classifies by `b4` header[24..27];
- `media.js` gains an Auto Connect mode: RegSubLink → wait for the dial-back → reuse the P1 AckSubChannel/Monitor path;
- wrap the sub-link in TLS before going live. TLS behaviour on a CP Plus sub-link is still unknown and is the next question after E-V5.

## 9. E-V5 result (approved; run once, 21 Dec 2026 08:52:00–08:52:20 UTC): SUCCESS

Script `ev5/ev5.mjs`; log `ev5/ev5-2026-12-21T08-52-01-081Z.log`. Nothing else talked to the recorder. No video was saved.

### 9.1 What happened, step by step

1. **Listener on :7000.** The recorder's first dial was a stale retry: it reset after our preamble, before any login, and nothing else had been sent. Its next dial (port 58494) registered normally:
   - `be` reply, then `b4` type 7 `NVR001`;
   - the main `b4` header is `b4 00 00 00 3f 00 00 00 07 00 … 00 01 00 … 00`, with **bytes 24..27 = 0** and byte 17 = 0x01.
   - Then TLS, then login OK (tries left 5).
2. **Sent the one SDK-observed request**, `AddObject Dahua.Device.Network.RegSubLink.Port Use:3 IP:0.0.0.0 Port:0 Token:`. The reply came in 19 ms:
   `Method:AddObjectResponse` `ParameterName:Dahua.Device.Network.RegSubLink.Port` `FaultCode:OK` `IP:0.0.0.0` `Port:0` **`ConnectID:5904037`** `Use:3`.
   The device chose the ID, and the reply uses exactly the field names the SDK requires.
3. **Dial-back 123 ms later** from 192.168.1.5:58496 to our :7000, to the same address and port as the registration.
   - The recorder spoke first, **in plaintext, with no preamble and no TLS**, sending a 95-byte `b4` frame.
   - Its header was `b4 00 00 00 3f 00 00 00 07 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 a5 16 5a 00 01 00 00 00`:
     - type 7, payload `NVR001`;
     - **bytes 24..27 = 5904037, the ConnectID**;
     - byte 28 = 1;
     - byte 17 = 0, where the main registration has 1.
4. **Plaintext `AckSubChannel`** (`SessionID:207871961`, `ConnectionID:5904037`, `Encrypt:0`): `GetParameterNamesResponse … FaultCode:OK`.
5. **`Monitor.General`** with `channel:1` (Meeting Room 1), `state:1`, `stream:1` (sub): `FaultCode:OK`.
   - The first `bc` frame arrived 1.07 s later.
   - Over about 11 s: **260 `bc` frames, 36,844 bytes, 260 valid CPAV packets**, about 25 fps.
   - `a1` keepalives on the sub-link were answered with `b1`.
6. **Content check.** The first keyframe is HEVC 640x368 (coded size), 25 fps, 2,762 B. Its NAL units are `[32 VPS, 33 SPS, 34 PPS, 19 IDR]`: a complete, well-formed keyframe.
   - There is no ffmpeg on this PC, so we did a structural check only and **no pixel decode**.
   - The same CPAV/HEVC stream already decodes in P1.
7. **Shutdown:**
   - `Monitor.General state:0` → OK;
   - `DeleteObject Dahua.Device.Network.ControlConnection.Passive ConnectionID:5904037` → `DeleteObjectResponse FaultCode:OK`; the recorder then closed the sub-link;
   - `global.logout` → OK;
   - listener stopped.

### 9.2 Recorder health

| | Before (08:48:56 UTC) | After (08:52:47 UTC) |
|---|---|---|
| Login / tries left | OK / 5 | OK / 5 |
| Recorder clock | 14:18:48 | 14:22:39 (continuous; 8 s behind the PC) |
| `magicBox.getUpTime` | `{"info":null}` (not informative) | same |
| Log entries in the test window | — | only our own logins and logouts: **no Shutdown, Reboot or Over Temperature** |

Auto Connect is left as it was, pointing at 192.168.1.35:7000. While nothing listens, the recorder redials every ~10 s and is refused. That is harmless.

### 9.3 Temperature and restarts today (recorder log 00:00–14:18, 249 entries)

- **Over Temperature:** two alarms, both `Location:CPU`, `Temperature:80.00 °C`:
  - **11:37:53**;
  - **13:34:36**, during the load test.
- **Shutdown / Reboot:** one pair, logged at 13:01:23:
  - "Shutdown Time: 21/12/2026 12:59:52";
  - "Reboot Flag: 0x01[0x68]".
  - That is the reboot already known from §10.4. There was **no temperature alarm next to it**: the nearest are 11:37 and 13:34.
- **Other context:**
  - Channels 1–3 were toggled off and on at the local GUI at 11:34–11:35 ("Saved <Live> config", Local Login).
  - 4 failed logins plus "Session Brute Force Attack" from this PC at 12:02–12:11. These are known from earlier testing.
  - The Auto Connect change at 12:48:14.

### 9.4 What the app needs for P2 (Auto Connect live video)

1. **`autoconnect.js` classification:**
   - a plaintext `b4` type-7 frame whose header bytes 24..27 are **0** means a main registration;
   - **non-zero** bytes 24..27 mean a sub-link for that ConnectID.
   - The recorder sends the sub-link `b4` unprompted, within about 0.1 s. Main registrations also arrive unprompted if we wait, so wait up to about 1 s before sending the preamble, then classify. **Never send the preamble on a sub-link.**
   - Hand the sub-link socket to the waiting stream by ConnectID. Close unmatched sub-links, and close them after a timeout.
2. **`media.js` Auto Connect mode:**
   - on the registered session, `f4` `AddObject …RegSubLink.Port Use:3 IP:0.0.0.0 Port:0 Token:` → read `ConnectID`;
   - await the matching sub-link for up to 5 s;
   - send plaintext `AckSubChannel` (SessionID, ConnectionID = ConnectID, Encrypt 0) and expect OK;
   - then the existing P1 path: `Monitor.General`, the `bc`/CPAV demux, `a1` keepalives;
   - stop with `state:0`, then **`DeleteObject ControlConnection.Passive ConnectionID:<id>`**.
   - Add `regSubLink()` and `deleteConnection()` builders to `f4.js`, with tests that use these observed strings.
3. **`session.js`:** pick the registration frame by command byte (`b4`), not `frames[1]`. Ignore a first dial that resets before TLS, as seen today.
4. **Limits:** keep the per-recorder stream cap. Each stream is one RegSubLink and one inbound socket.
5. **Security, before going live on test8:**
   - The sub-link was **plaintext** (`Encrypt:0`, and the recorder sent no preamble or TLS). Live video would cross the internet unencrypted.
   - Options:
     - test whether the recorder accepts preamble+TLS on its sub-link (one approved experiment);
     - use `Encrypt:1` / RPAC-128 (`cipher`/`salt` on `Monitor.General`, as KVMS and the SDK send);
     - accept plaintext only over a VPN.
   - This needs a decision.
6. **Rollout** (each needs approval): deploy to test8 behind the flag, then point Auto Connect back to `test8.logimeter.com:7000`. The sub-links will follow the registration address.

## 10. E-V6: encrypted sub-link (approved 21 Dec 2026): observed offline, then run once on the real recorder: SUCCESS (§10.4)

Files: `investigation/ev6/`.
- Harness: `sdk_platform6.py` (E-V4 platform plus `emTLSCap` from env `TLS`), `fake_recorder6.mjs` (E-V4 fake that can follow the SDK into TLS as the TLS server, with a throwaway loopback cert in `testcert/`), `run6.sh`.
- Runs: `fake_t*.out`, `sdk_t*.out`, `sdklog_t*.log`.
- Real-attempt script, ready but not run: `ev6.mjs` and `enc_sublink.mjs`. Offline test: `mock_sub_test.mjs`.

Isolation: loopback 127.0.0.1:17000 and :17101 only, dummy SDK credentials, nothing decompiled. Only the SDK's traffic and its own log were observed.

### 10.1 What the stock Dahua NetSDK does for an encrypted sub-link (observed)

The option is `NET_IN_LOGIN_WITH_HIGHLEVEL_SECURITY.emTLSCap` (`EM_LOGIN_TLS_TYPE`). Per the SDK header comment, it is supported together with `emSpecCap = SERVER_CONN`.

| emTLSCap | Main link | Sub-link `AckSubChannel` | Sub-link transport | Run |
|---|---|---|---|---|
| 0 none | plaintext `a0 05` | `Encrypt:0` | plaintext | t0 |
| 1 adaptive | `a0 07` preamble → TLS | **`Encrypt:1`** | **TLS** | t1 |
| 2 compel | `a0 07` preamble → TLS | **`Encrypt:1`** | **TLS** | t2c, t2d, t2e |
| 3 main only | `a0 07` preamble → TLS | `Encrypt:0` | plaintext | t3 |
| 4 general | plaintext `a0 05` (no TLS in SERVER_CONN mode) | `Encrypt:0` | plaintext | t4 |

**Main link in TLS mode.** After the device's `b4`, the SDK sends `a0 07 00 60 … 05 02 00 01 00 00 a1 aa`. That is the same as the CP Plus `ae 07 00 60` except byte 0. In both, byte 1 = `07` announces TLS.
- The SDK only goes on if the device answers with a **`b0`** header (`b0 00 00 78 00000000 01 0f …`). With the CP Plus-style `be` it timed out (t2).
- The SDK is then the **TLS client**. Its ClientHello is `16 03 01 01 2e 01 00 01 2a 03 03 …`, 307 B. That is the same length and layout as the CP Plus web plugin's ClientHello (`handshake-evidence.md`).
- Inside TLS, the SDK repeats the `a0 07` header as its realm request (byte 27 = 01). The login is then unchanged.

**The encrypted sub-link sequence** (modes 1 and 2, identical every run):
1. dev→SDK: plaintext `b4` with the ConnectID at bytes 24..27. This is exactly what the real recorder sent in E-V5.
2. SDK→dev: **plaintext** `f4`, header `f4 00 00 00 <len> 0…`:
   `TransactionID:0` `Method:GetParameterNames` `ParameterName:Dahua.Device.Network.ControlConnection.AckSubChannel` `SessionID:<main>` `ConnectionID:<id>` **`Encrypt:1`**
3. dev→SDK: **plaintext** `GetParameterNamesResponse … FaultCode:OK`.
   - **The SDK waits for this reply.** With the reply held for 800 ms (t2d), the ClientHello came within 1 ms *after* it. The SDK log shows `TrySSL` at the same instant.
4. SDK→dev: TLS 1.2 ClientHello. **The platform is the TLS client and the recorder is the TLS server.** There is **no preamble** on the sub-link.
5. On the main link, `Monitor.General` (with `cipher:RPAC-128` `salt:…`, as always) is sent only after the sub-link TLS is up.
6. `bc` media and the `a1`/`b1` keepalives then run inside the sub-link TLS. The SDK received about 1.07 MB of captured CPAV through it (t2d, t2e), and stopped with `state:0` + `DeleteObject`, as in plaintext mode.

**Where P1's "TLS sub-connection" came from.** It was **not observed** from KVMS: KVMS used plaintext `Encrypt:0` on every media connection (capture `2026-12-21T06-37-49-345Z`, conns 3–8). `probe_tls_sub.mjs` was our own probe on the *direct* route, where we dial the recorder's 25001. That port accepts `ae` preamble + TLS from any client. The probe also sent `Encrypt:0` inside TLS. That sequence does not apply to a dial-back, where the recorder speaks first with a plaintext `b4`. The SDK sequence above is the only observed encrypted sub-link sequence.

**RPAC-128 is not transport encryption.** `cipher:RPAC-128` + `salt` on `Monitor.General` only makes the recorder send `Private.Device.notifyMediaVK` (a video key) on the sub-link. In the KVMS capture the video stayed plaintext HEVC even with cipher/salt sent. It would only matter if stream encryption were enabled in the recorder, which is a recorder setting and not approved. It does not encrypt the link.

### 10.2 First try at 09:30 UTC: not run (recorder unreachable); see §10.4 for the run

Pre-contact checks at 09:30 UTC:
- nothing was listening on :7000;
- no connection to 192.168.1.5.

The read-only health check (`p2-live/health.mjs`) then failed at **TCP connect**: `UNREACHABLE`, so no credentials were sent. The cause:
- This PC is now on Wi-Fi **192.168.4.75** (gateway 192.168.4.1), not 192.168.1.35.
- `ping 192.168.1.5` → "Destination host unreachable" from 192.168.4.1.
- The recorder's Auto Connect points at 192.168.1.35:7000, so it cannot reach this PC either.

There was zero recorder contact. No setting was changed. Nothing was sent to test8. See `ev6/health-before.txt`.

**Ready to run once the PC is back on the recorder's LAN as 192.168.1.35.** `ev6.mjs` reproduces E-V5 unchanged up to the dial-back's `b4`, then only the observed steps 2–4. It then runs Meeting Room 1 (index 1), sub stream, for 30 s. It stops at the first deviation:
- the ack reply is not plaintext `f4` OK;
- any extra plaintext arrives after the ack;
- the recorder starts TLS itself;
- the TLS handshake fails within 5 s;
- there are no `bc` frames within 5 s;
- either session drops.

It always cleans up: `state:0` if started, then `DeleteObject ControlConnection.Passive`, then logout, then the listener stops.

Wire proof is built in, and nothing is saved:
- The raw TCP bytes are walked as TLS records. Any non-TLS record header is flagged.
- The raw bytes are scanned for `CPAV` and the HEVC VPS start code `00 00 01 40 01`.
- After decryption, the stream is checked for CPAV parsing and the keyframe's NAL units `[32,33,34,19…]`.

`mock_sub_test.mjs` passes 3 of 3 cases against a loopback mock recorder:
- **ok:** TLS records only, 0 CPAV/VPS markers on the wire, 100 bc frames, keyframe NAL `[32,33,34,19]`;
- **plaintext after ack:** STOP;
- **silent device:** STOP.

As a control, 102 of the 120 plaintext capture frames contain `CPAV`.

Run with:

```
CPPLUS_USER=… CPPLUS_PASS=… node investigation/ev6/ev6.mjs
```

Run `p2-live/health.mjs` before and after it.

**Open risk (only the real attempt can answer it).** CP Plus changed the main link's preamble byte (`ae`/`be` instead of `a0`/`b0`). It may also differ on the sub-link. In that case the recorder will answer `Encrypt:1` with an error, or will not complete TLS. Either way the script stops and cleans up. Stop-and-report is then the outcome; no variants are tried.

### 10.3 What the app would need (not implemented)

- **`f4.js`:** `ackSubChannel({ …, encrypt })` so it can emit `Encrypt:1`.
- **`autoconnect.js` / `dial-in.js` / `sub-links.js`:** classification is unchanged (plaintext `b4`, bytes 24..27). Hand the raw socket over with any bytes read after the `b4`. There should be none.
- **`media.js` (Auto Connect mode):**
  1. send `AckSubChannel Encrypt:1` in plaintext;
  2. read exactly one plaintext `f4` reply and require OK, with nothing after it;
  3. `tls.connect({ socket, rejectUnauthorized:false, TLSv1.2 })`, as in `session.js#startTls`, but with no preamble;
  4. then the existing parser and keepalives run on the TLS socket;
  5. send `Monitor.General` only after `secureConnect`.
- **Certificate.** The recorder's certificate is self-signed ("CP PLUS International"). For real protection against an active attacker, pin the certificate seen on the main session for the same recorder, and reject a sub-link whose certificate differs. Without pinning, this only stops passive sniffing.
- **Flag.** Keep plaintext (`Encrypt:0`) behind a flag as the fallback, and make encrypted the default for test8 only after the real attempt succeeds.
- **If the real attempt fails,** the remaining options are:
  - enable encryption on the recorder side (a recorder setting; needs approval);
  - run plaintext only inside a VPN or WireGuard tunnel between the site and test8.

### 10.4 E-V6 real attempt (run once, 21 Dec 2026 09:35:31–09:36:11 UTC): SUCCESS

The PC was back on the recorder's LAN as 192.168.1.35. Before contact:
- nothing was listening on :7000;
- there were no connections to 192.168.1.5.

Log: `ev6/ev6-2026-12-21T09-35-31-421Z.log`. Health: `ev6/health-before-2.txt`, `ev6/health-after.txt`. No video was saved. No retries and no variants.

1. **Registration.** The first dial (:59294) was the usual stale retry: it reset after our preamble, before any login. The next dial (:59296) went preamble → TLS → login OK, session 686971482, tries left 5.
2. **`RegSubLink`** → `FaultCode:OK`, **`ConnectID:4390289`**. The dial-back from :59298 arrived 0.3 s later. Its first frame was a plaintext 95-byte `b4` with `[24..27]` = 4390289 and byte 28 = 1, exactly as in E-V5.
3. **SDK-observed step:** plaintext `AckSubChannel … Encrypt:1` (header `f4000000a7…`).
   - The recorder answered in plaintext 114 ms later: `GetParameterNamesResponse … FaultCode:OK` (header `f4000078b2…`).
   - Nothing else arrived before TLS.
4. **TLS as the client, no preamble:** up in 220 ms, `TLSv1.2 ECDHE-RSA-AES128-GCM-SHA256`. Peer CN=192.168.1.5, issuer `Root/CP/CP PLUS International`.
5. **`Monitor.General`** channel 1 (Meeting Room 1), `stream:1`, `state:1` → OK. The first `bc` frame arrived 675 ms later.
6. **Media over 30 s:** 779 `bc` frames, 126,579 B, 779 valid CPAV packets (about 26 fps). The six `a1` keepalives were each answered with `b1` inside TLS. There was no parse error.
7. **Encryption on the wire.** The raw TCP bytes were 199,459 B, all of them TLS records: 1 ChangeCipherSpec, 5 handshake and 1,564 application-data records, with **no non-TLS bytes**.
   - **0 `CPAV` markers and 0 HEVC VPS start codes** on the wire.
   - As a control, plaintext CPAV has a `CPAV` marker in about 85% of `bc` frames.
8. **After decryption:** valid CPAV. The first keyframe is HEVC 640x368 at 25 fps, 1,782 B, NAL units **[32 VPS, 33 SPS, 34 PPS, 19 IDR]**. This was a structural check only; there is no ffmpeg on this PC.
9. **Cleanup:** all steps OK.
   - `Monitor.General state:0` → OK;
   - `DeleteObject ControlConnection.Passive ConnectionID:4390289` → OK, and the recorder closed the sub-link;
   - `global.logout` → OK;
   - listener stopped.
   - Afterwards only a `TIME_WAIT` remnant of the sub-link remained on :7000; **nothing was listening**.

**Certificate (for pinning).** The same certificate was on both links:
- SHA-256 `89:19:8F:8E:80:B3:E3:C0:F3:63:DB:E5:D3:33:27:C3:2C:FA:EE:C1:F3:92:3E:4C:90:89:7D:F8:AD:2C:4B:29`;
- CN=192.168.1.5, issuer O=Root/OU=CP/CN=CP PLUS International;
- valid 10 Dec 2026 11:38:18 GMT → 3 Dec 2056.

The validity start matches the date in `findings.md` F23, so the certificate has survived at least the 12:59 reboot today. Recheck it after the next reboot before relying on a pin.

**Recorder health:**

| | Before (09:35:23 UTC) | After (09:36:23 UTC) |
|---|---|---|
| Login / tries left | OK / 5 | OK / 5 |
| Recorder clock | 15:05:14 | 15:06:14 (continuous: 60 s for 59.5 s of PC time) |
| Log 14:50–15:30 | motion events only | plus our health login/logout (15:05:14–15) and the E-V6 login/logout (15:05:29–15:06:02); **no Shutdown, Reboot or Over Temperature** |

**Conclusion.** The CP Plus recorder accepts the stock-SDK encrypted sub-link sequence unchanged. Unlike the main link, the sub-link needs no CP Plus-specific preamble byte. Auto Connect video can therefore be TLS end to end: the main link is TLS already, and the sub-link is now proven TLS. §10.3 lists the app changes. Add certificate pinning with the fingerprint above, and compare it against the main session's certificate.

### 10.5 In the app, and one live run through the app's code (21 Dec 2026 09:46:45–09:49:12 UTC): SUCCESS

§10.3 is now implemented in `nvr-viewer` (`src/cpplus/sub-link-tls.js`, `media.js`, `sub-links.js`, `f4.js`). Encrypted sub-links are the default; `NVR_APP_CPPLUS_SUBLINK_TLS=0` is the plaintext fallback. The sub-link certificate must equal both the main session's certificate and the record's `tlsPin`; otherwise the link is refused, released with `DeleteObject`, and a rate-limited warning is logged.

The live run used `p2-enc/p2enc.mjs`. Log: `p2-enc/p2-enc-2026-12-21T0946Z.log`. Health: `p2-enc/health-before.txt` and `p2-enc/health-after.txt`. No retries and no video saved.
- **Streams:** Meeting Room 1 sub ran 60 s, then Director Cabin 2 main was added and both ran together for 60 s.
- **Wire:** both sub-links carried one plaintext `f4` each way, then TLS records only. There were 0 `CPAV` markers and 0 VPS start codes on the wire.
- **Keyframes:** valid HEVC `[32,33,34,19]` at 640x368 and 1920x1088.
- **Stops:** each ran state 0 → `DeleteObject` OK → the recorder closed the link.
- **Recorder:** tries left 5; no reboot, shutdown or temperature event.
