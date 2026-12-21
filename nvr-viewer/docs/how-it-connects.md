# How NVR Viewer connects to Hikvision and CP Plus recorders

NVR Viewer talks to Hikvision and CP Plus recorders without their apps or clouds. It has four
routes, picked by **brand** and by **where the recorder is**. On your network the app calls the
recorder. At another site the recorder calls the server, so nothing needs opening at that site.

**In short:**

- **Three of the four routes** use the brand's own standard interfaces. They should work on any
  recent recorder of that brand.
- **One route, the CP Plus recorder protocol,** was worked out on our own unit. Check it once for
  each new CP Plus firmware family before relying on it.
- **A Hikvision recorder at another site** is set up with an **ISUP key**, not a user name and
  password.

![The four routes: the app calls recorders on the same network; recorders at other sites call the server](images/connect-routes.svg)

*Solid arrows: the app opens the connection. Dashed arrows: the recorder opens it, from behind its
own router. The remote site needs no port forwarding, VPN or cloud account.*

| | Same network (or VPN) | Another site (internet) |
|---|---|---|
| **Hikvision, Prama, HiLook** | App calls the recorder: ISAPI for questions, RTSP for video | Recorder dials our ISUP gateway on 7660 (video on 7661) |
| **CP Plus (Dahua family)** | App calls the recorder: Dahua web API or the recorder protocol on 25001, RTSP for video | Recorder dials the app on 7000 (Auto Connect). No video yet |

Contents:

1. [In plain words](#1-in-plain-words)
2. [Words you'll meet](#2-words-youll-meet)
3. [Hikvision on your network](#3-hikvision-on-your-network-isapi-and-rtsp)
4. [Hikvision at another site](#4-hikvision-at-another-site-isup-through-the-gateway)
5. [CP Plus on your network](#5-cp-plus-on-your-network-web-api-or-recorder-protocol)
6. [CP Plus at another site](#6-cp-plus-at-another-site-auto-connect)
7. [The video path](#7-the-video-path)
8. [Every recorder of the brand, or just ours?](#8-every-recorder-of-the-brand-or-just-ours)
9. [Security](#9-security)
10. [Limits and next steps](#10-limits-and-next-steps)

---

## 1. In plain words

**The app does two jobs: it asks recorders questions, and it carries their video.**

- **Questions and commands:** a recorder (NVR) is a small computer with disks that records
  several cameras. Every brand gives it a door for questions: which cameras it has, which are
  online, what time it is, how full the disks are.
- **Video:** a second door gives a continuous stream per camera, usually in two qualities.

The manufacturer's phone app and cloud use those same doors. NVR Viewer uses them directly, from a
server you control. It shows every camera of every recorder on one wall in a browser.

**Who calls whom depends on where the recorder is:**

- **Same network:** the server can reach the recorder's address, so the app simply calls it, like
  opening its web page.
- **Another site:** the recorder sits behind that site's internet router. Often it is also behind
  the internet provider's shared address (CGNAT), so nothing outside can call in. Both brands
  therefore have a "call home" setting. You give the recorder our server's address, and it keeps a
  connection open to us. Every question and every video stream then travels over connections the
  recorder opened.

> Think of a phone that can make calls but cannot receive them. We cannot ring it, so we ask it to
> ring us and stay on the line.

## 2. Words you'll meet

| Word | Meaning |
|---|---|
| Channel | One camera slot on a recorder. Camera 1 is channel 1. |
| Main and sub stream | Each camera sends a full-quality stream (main) and a small one (sub). The wall uses sub streams. An enlarged camera, or "High" quality, uses the main one. |
| H.264, H.265 | Video compression formats. H.265 is about half the size for the same picture, but not every browser can play it. |
| RTSP | The standard way to pull a live stream from a camera or recorder, usually on port 554. Used on the local network. |
| ISAPI | Hikvision's documented web API: plain HTTP requests with XML answers, e.g. `/ISAPI/System/deviceInfo`. |
| CGI API | Dahua's (and so CP Plus's) web API: HTTP requests like `/cgi-bin/magicBox.cgi?action=getSystemInfo`. |
| Digest authentication | The usual login for both web APIs. The password is never sent: the recorder sends a challenge and the app answers with a hash built from it. |
| Port | A numbered door on a computer: 554 is RTSP, 7000 is our Auto Connect listener, 7660 and 7661 are ISUP. |
| NAT and CGNAT | A router lets the devices behind it call out but blocks calls in. With CGNAT the provider shares one address among many customers, so even port forwarding is impossible. |
| Auto Connect | CP Plus's "call home" setting. The recorder dials a platform on port 7000 and gives its Registration ID. |
| ISUP 5.0 | Hikvision's "call home" protocol, formerly called EHome, found under Platform Access. The recorder gives a Device ID and proves itself with an ISUP key. |
| ISUP key | A secret typed on the recorder and in our app. It works like a password, but it is the recorder that proves itself to us, not us to the recorder. |
| ISUP gateway | Our small companion service that speaks ISUP, in its own Docker container next to the app. |
| go2rtc | An open-source media server inside the app's container. It takes a camera stream and hands it to browsers. |
| ffmpeg | The standard video tool. Here it reads ISUP video and, only when needed, converts H.265 to H.264. |
| MSE | Media Source Extensions: the browser feature that plays video fed piece by piece over a WebSocket. |
| Docker | Packages each service with everything it needs, so it runs the same on any server and stays fenced off from the rest. |

## 3. Hikvision on your network: ISAPI and RTSP

This is the plain, documented route, the same one Hikvision's own tools use. The app logs in with
a user that exists on the recorder, using HTTP digest authentication.

| Request | What it gives |
|---|---|
| `/ISAPI/System/deviceInfo` | Model, serial number, firmware. It also tells a recorder from a single camera. |
| `/ISAPI/ContentMgmt/InputProxy/channels` | The cameras on a recorder, with names |
| `/ISAPI/ContentMgmt/InputProxy/channels/status` | Which cameras are online |
| `/ISAPI/Streaming/channels/101/picture` | A still picture (camera 1, main stream) |
| `/ISAPI/ContentMgmt/Storage` | Disks and how full they are |
| `/ISAPI/System/time` | The recorder's clock |

**How video is named.** A stream ID is the channel number followed by `01` for the main stream
or `02` for the sub stream. Camera 3's small stream is `302`:

```
rtsp://user:password@192.168.1.64:554/Streaming/Channels/302
```

**Protecting the recorder.** Hikvision locks a user out for a while after several wrong
passwords. So the app:

- sends one request at a time to each recorder;
- after a failed login, stops and waits instead of retrying;
- never logs passwords, and masks them in go2rtc's log lines.

## 4. Hikvision at another site: ISUP through the gateway

ISUP is Hikvision's protocol for recorders that report to a central platform, the same mechanism
large monitoring centres use. We built the gateway, a small C++ service, on Hikvision's ISUP SDK
library. The protocol's encryption and packet layouts are not published. So the SDK does the
protocol work, and our code decides who may connect and what to ask.

![Sequence: register, ask, watch](images/connect-isup-sequence.svg)

*Every arrow to the recorder travels over a connection the recorder opened. The thick dashed
arrows are video.*

### Registering (steps 1 to 3)

1. The recorder connects to port 7660 and sends its Device ID.
2. The SDK asks our code, through a callback, for that device's ISUP key. The gateway picks it:
   - **the recorder's own key**, sent by NVR Viewer, when there is one;
   - otherwise **the optional shared `ISUP_KEY`**, if that device is allowed to use it;
   - with **no key at all**, the gateway refuses the registration and logs why.
3. The SDK checks the recorder with the key and agrees a session key with it. We mark the device
   as online and answer its other setup questions, such as which platform address to use (we
   give our own).

### Asking (steps 4 to 7)

The app's Hikvision driver is the same one used on the local network. Over ISUP its requests go
to `/isapi/<deviceId>/…` on the gateway, which hands each one to the SDK's pass-through call. The
recorder answers inside the ISUP session, and the gateway returns the answer as ordinary HTTP. So
camera lists, status and disks work exactly as they do on the local network.

### Watching (steps 8 to 13)

1. The gateway asks the recorder, over the ISUP session, to start a stream and push it to port
   7661.
2. The recorder opens a second connection and sends the video as MPEG-PS with H.265 inside.
3. The gateway serves it as a never-ending HTTP response.
4. go2rtc reads it through ffmpeg (`#input=isup`), copying the video unchanged, and passes it to
   the browser.

### Why there is no user name or password

Over ISUP the recorder proves itself to us with its key; we never log in to it:

- Our requests travel inside the session the recorder opened, and the recorder trusts that
  session.
- The gateway only accepts the app's calls with a private token, on an internal Docker network.

A login typed in the form had no purpose, so the form now asks for the **ISUP key** instead. It
stores no login for these recorders.

### Each recorder has its own key

- **Where you type it:** when adding the recorder (or press "Make a key"), then the same key on
  the recorder.
- **How it reaches the gateway:** the app sends the full list of Device ID and key pairs when it
  starts, after every change, and every 30 seconds. The gateway holds keys in memory only.
- **What gets logged:** neither side ever writes a key to a log. The gateway logs only whether a
  recorder was checked against its own key or the shared one.
- **When a change takes effect:** a changed key applies at the recorder's next registration.

> **A quirk we design around.** On our DS-7632NI-K2 (firmware V4.31), asking for a still picture
> over ISUP drops the whole session. The gateway therefore never asks. It makes pictures from
> keyframes of the sub stream with ffmpeg, which is safe on every model, with or without the
> quirk.

## 5. CP Plus on your network: web API or recorder protocol

CP Plus recorders are built on Dahua's platform, so they understand Dahua's interfaces. The app
has two ways in.

### 5.1 The web API (Dahua CGI)

This is the standard route: HTTP with digest authentication. For example,
`magicBox.cgi?action=getSystemInfo` gives the model and `configManager.cgi?action=getConfig&name=…`
gives settings. Video comes over RTSP (`subtype=0` is the main stream, `1` the sub stream):

```
rtsp://…:554/cam/realmonitor?channel=3&subtype=1
```

On some CP Plus firmware the web login refuses outside apps. That is why the second route exists.

### 5.2 The recorder protocol (port 25001)

This is the binary protocol CP Plus's own PC and phone software uses. It is not documented. We
worked it out by watching our own recorder (CP-UNR-4K2041-V4, firmware 1.00.14) talk to its own
client. The steps:

1. **Plain preamble.** A fixed 32-byte packet starting `ae 07`. It switches the port into its
   encrypted login mode.
2. **TLS 1.2.** A normal encrypted tunnel, like HTTPS. The recorder's certificate is self-signed,
   so it secures the line but does not prove identity.
3. **Realm request.** An `ae 05` frame. The recorder answers with a realm
   (`Login to <serial>`) and a one-time random number.
4. **Login proof.** Two MD5 hashes glued together, so the password itself never crosses the
   wire. This is Dahua's standard scheme:

   ```
   gen2 = MD5( user ":" realm ":" password )          // upper-case hex
   h1   = MD5( user ":" random ":" gen2 )
   gen1 = 8 chars: MD5(password), byte pairs summed mod 62 → [0-9A-Za-z]
   h2   = MD5( user ":" random ":" gen1 )
   send   user "&&" h1 h2                             // 64 hex characters
   ```

5. **JSON-RPC.** Once logged in, every question is a small JSON message in an `f6` frame, for
   example `magicBox.getDeviceType` or `LogicDeviceManager.getCameraState`.
   `global.keepAlive` keeps the session open.
6. **Secret calls.** Calls that carry camera passwords (`secGetCameraAll`, `secSetCamera`) are
   wrapped again. Each call gets a fresh AES-128 key, itself encrypted with the recorder's RSA
   public key.

The app also uses this protocol to read and add the cameras attached to a CP Plus recorder, and to
change its settings. The web API on our unit would not allow either.

## 6. CP Plus at another site: Auto Connect

With Auto Connect turned on, the recorder dials our server on port 7000 and announces its
Registration ID. From there it is the recorder protocol from section 5.2, with one twist: the
recorder opened the connection, but we still play the client and log in to it.

The app's Auto Connect listener:

1. matches the ID to a saved recorder;
2. logs in with that recorder's user name and password;
3. keeps the session for every later question.

![Same network versus Auto Connect](images/connect-cpplus-autoconnect.svg)

*Only the direction of the first connection changes. Everything after it is shared code, which is
why remote CP Plus recorders get the same camera list, status and settings as local ones.*

**What is not built yet: live video from a CP Plus recorder at another site.**

- RTSP needs us to call the recorder, which we cannot do there.
- The recorder protocol can carry video inside the session (CP Plus's phone app does this), but
  that part is not built.

Today a remote CP Plus recorder shows its cameras, status and settings, but no video.

## 7. The video path

**One video path serves every source, and H.265 is passed through when the browser can play it.**

1. **Source.** An RTSP address on the local network, or the gateway's `/live/<id>/<stream>` for
   ISUP. The app registers each stream with go2rtc when a tile asks for it.
2. **go2rtc.** Reads the source once, however many people watch. Video is copied unchanged,
   using about 1% of a CPU core per camera.
3. **Fallback for H.265.** A second source, `ffmpeg:<name>#video=h264`, converts to H.264, but only
   for a browser that cannot play H.265. Conversion costs far more CPU, so it starts only when
   needed.
4. **To the browser.** Over the app's `/media` WebSocket, behind the same login as the page. The
   browser plays it with MSE.
5. **Saving work.** The app avoids playing video nobody is watching:
   - Only tiles on the current page play.
   - A tab hidden for 30 seconds pauses its video.
   - Paused cameras keep their last picture and fetch nothing.
   - The wall uses sub streams; main streams play only when a camera is enlarged or set to High.

## 8. Every recorder of the brand, or just ours?

Nothing in the code is tied to our two units. IDs, keys, names, channel counts and ports are all
read from the recorder or typed in the form. The open question for each route is how consistently
the brand behaves across models and firmware.

| Route | How far it reaches | Notes |
|---|---|---|
| Hikvision on your network (ISAPI + RTSP) | **Brand standard** | Documented and unchanged for years. The same on Prama, HiLook and Hikvision IP cameras. Expect it to work. Some firmware numbers channels differently for analogue and IP inputs; the app reads the list rather than assuming. |
| CP Plus web API on your network (Dahua CGI + RTSP) | **Brand standard** | The same on Dahua and most CP Plus recorders. The catch is CP Plus firmware that blocks outside web logins. Those recorders need the recorder protocol. |
| Hikvision at another site (ISUP 5.0 via the gateway) | **Brand feature, depends on firmware** | A standard Hikvision feature on recorders whose Platform Access offers ISUP 5.0. The gateway does not support older firmware that only offers EHome 2.0 or 4.0. On many firmwares ISUP and Hik-Connect cannot be on together. The picture quirk was seen on one model and is avoided for all. |
| CP Plus recorder protocol (25001, local) | **Tested on one unit** | The login hash and JSON-RPC calls are Dahua's standard and widely shared. The plain preamble and TLS wrapper are what our unit does. Newer Dahua-family firmware does the same, older ones may not. Check one recorder per firmware family. |
| CP Plus at another site (Auto Connect, 7000) | **Tested on one unit** | The same protocol as above over the recorder's own connection, so the same caveat applies. Dahua-brand recorders have a similar "Auto Register" setting that we have not tried. |
| Video path (go2rtc, ffmpeg, MSE) | **Brand-independent** | Works for any H.264 or H.265 source. H.265 plays directly in browsers that support it (recent Chrome, Edge and Safari on most hardware). Other browsers get the H.264 fallback, at a CPU cost on the server. |

## 9. Security

**Access:**

- The whole app sits behind the web server's login (Basic Auth on test8).
- The gateway's API is on a private Docker network and needs a token.
- Apart from the web page itself, behind its login, only ports 7000, 7660 and 7661 face the
  internet.

**Secrets:**

- Recorder passwords and ISUP keys are stored in `data/nvrs.json` (mode 600) and never sent to
  the browser. The page only learns that a key is saved.
- The gateway token and settings live in env files (mode 600) that are never copied into an
  image.
- Each ISUP key is tied to one Device ID, so one recorder cannot use another's key. Two saved
  recorders cannot share a Recorder ID.
- Logs never contain passwords or keys.

**Protecting the recorders:**

- One request at a time per recorder, and no automatic retries after a wrong password.

**Third-party code:**

- Hikvision's SDK files come from an unofficial mirror and are checked against fixed checksums.
- They run only inside the gateway's locked-down container: no root, a read-only file system, no
  capabilities.
- They are never shipped with our code.

## 10. Limits and next steps

1. **Remote CP Plus video.** Carry video inside the Auto Connect session, the way CP Plus's own
   app does. This is the largest missing piece.
2. **A gateway without Hikvision's SDK.** "Path 1": rebuild the ISUP handshake in Node from our
   captures, so the gateway and its third-party binaries go away.
3. **Changed ISUP keys.** A new key takes effect at the recorder's next registration. A recorder
   already online stays online until it reconnects.
4. **Older Hikvision firmware.** EHome 2.0 and 4.0 are not supported. Such recorders still work
   on the local network.
5. **HTTPS to recorders.** Certificate checks are skipped because recorders use self-signed
   certificates. Use HTTPS to a recorder only on a LAN or VPN.

---

The model names and firmware versions are those of the two recorders this was built and tested
with: Hikvision DS-7632NI-K2 (V4.31) and CP Plus CP-UNR-4K2041-V4 (1.00.14). For setting up a
recorder step by step, see [setup-guide.md](setup-guide.md). For the CP Plus protocol work in full
detail, see [technical.md](technical.md).
