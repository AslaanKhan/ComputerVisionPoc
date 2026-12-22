# Overview — what the app does, in plain language

## The problem it solves

A CCTV **NVR** (Network Video Recorder) is a box that records several cameras. To watch those
cameras you normally use the manufacturer's own app or cloud (CP Plus KVMS / InstaOn, Hikvision
Hik-Connect, and so on). That ties you to their software and, usually, their cloud servers.

This app connects to the recorder **directly** and shows the cameras in a normal web page, with
no manufacturer software and no manufacturer cloud in the middle. You run it yourself, on your
own machine or server.

![Adding a recorder](images/platform-add-recorder.png)

## What you see

- A **list of recorders** you have added (left).
- A **list of cameras** for the selected recorder, with online/offline status.
- A **video wall** (1, 4, 9 or 16 tiles) that plays live video, with sub-stream or main-stream.
- An **inspector** (right) with the recorder's model, firmware, serial, clock and disks.

## How it reaches a recorder — four connection modes

When you add a recorder you pick a **Brand**. That choice decides how the app talks to it.

### 1. Hikvision / Prama (web API) — local network
The app calls the recorder's **ISAPI** web interface over HTTP(S) and plays video over RTSP.
Direction: **app → recorder**. The app has to be able to reach the recorder (same network, a VPN,
or a port forward). This is the original, built-in mode.

### 2. CP Plus / Dahua (web API) — local network
Same idea, but using the Dahua-style **CGI** web interface. Works when the recorder's web/CGI
login is open and reachable.

### 3. CP Plus / Dahua (private protocol) — local **or** remote
Some CP Plus firmware refuses the web/CGI login and only accepts its own client's encrypted
**private protocol** (on TCP port 25001). The app speaks that protocol itself. This mode works
two ways:

- **Direct** — the app dials the recorder on the local network (port 25001).
- **Auto Connect (remote)** — the recorder **dials into our server**. This is the important one:
  it works even when the recorder is behind carrier-grade NAT and has no public address of its
  own, because the recorder makes the outbound connection, not us. You give the recorder our
  server's address and a port, and it registers itself. See the [setup guide](setup-guide.md).

### 4. Hikvision / Prama over ISUP — remote
Hikvision's own "dial home" feature (**ISUP 5.0**, under Platform Access). The recorder **dials our
server** on port 7660, like CP Plus Auto Connect, and our **ISUP gateway** (a small companion
service) keeps that connection. The app sends its usual Hikvision requests through the gateway and
gets live video back over it. Choose **At another site**, brand Hikvision, and type the recorder's
Device ID as the **Recorder ID** and an **ISUP key** (no user name or password: the key is what the
recorder proves itself with). See the [setup guide](setup-guide.md#c-remote-recorder--hikvision-isup).

> **Why a separate "private protocol" mode?** Because the manufacturer's own software uses it, and
> on recorders where the web login is blocked it is the only way in. Working it out is the bulk of
> this project; the [technical doc](technical.md) tells that story.

## Local vs remote, in one line

| | App dials the recorder | Recorder dials the app |
|---|---|---|
| **Works on the same network / VPN** | Yes (all modes) | Yes |
| **Works remotely with no public IP at the site (CGNAT)** | No | **Yes — "Auto Connect"** |

## Adding a recorder

Press **+ Add**, choose the brand, fill in the details, and press **Test connection**:

- **Local recorder:** enter its IP address and the ports, plus a username and password that
  exist **on the recorder** (not your manufacturer-cloud login).
- **Remote recorder (Auto Connect):** leave the address empty and fill in the **Registration ID**
  — the device ID the recorder registers with. The app matches the recorder when it dials in.

Then **Save**. The recorder appears in the list and its cameras load.

## What works today

- Connect, log in, read device info, list cameras and see their status — **local and remote**.
- Live video over **RTSP** — on the local network (or VPN).
- **Hikvision recorders at another site**: everything, including **live video**, through the ISUP
  gateway (the recorder dials our server on port 7660).
- **CP Plus remote video** (video carried over the Auto Connect connection) is the one piece still
  to build; see the [technical doc](technical.md#what-works-today-and-what-is-left).
- On the wall: pages in every view, pause/play per camera or all at once, Standard/High quality,
  one camera enlarged in high quality.
- **Tours** that show your views one after another (and wait while you look), **pop-out windows**
  for a second screen, and **Replay** of the last 30 or 60 seconds on any live camera.
