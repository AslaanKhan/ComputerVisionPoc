# Setup guide — connecting a recorder

Two situations: the app can **reach the recorder** (same network or VPN), or the recorder is
**remote behind NAT** and must **dial into our server**. Pick the matching section.

A note on logins: use a username and password that exist **on the recorder itself**, not your
manufacturer-cloud account (CP Plus Online / Hik-Connect). Several wrong passwords in a row can lock
the recorder's user for ~30 minutes, so check the details before retrying.

---

## A. Recorder on the same network (or a VPN)

1. Open the app and press **+ Add**.

   ![Add recorder dialog](images/platform-add-recorder.png)

2. **Brand:**
   - **Hikvision / Prama** — for Hikvision-platform recorders (web API + RTSP).
   - **Dahua / CP Plus (CGI)** — for Dahua-platform recorders whose web/CGI login works.
   - **CP Plus / Dahua (private protocol)** — for CP Plus recorders whose web login is blocked; the
     app speaks the private protocol on port 25001.
   - **Detect automatically** — tries the two web-API brands in turn (it cannot detect the private
     protocol or a remote recorder, so pick the brand explicitly for those).
3. **IP address:** the recorder's address on your network, e.g. `192.168.1.5`. No `http://`, no port.
4. **Ports:** HTTP (80, or 443 with **Use HTTPS**), RTSP (554), and — for the private protocol — the
   **Private-protocol port** (25001).
5. **Username / password:** a user on the recorder.
6. Press **Test connection**. It should show the model and firmware. Then **Save**.

Video plays over RTSP, so the camera streams must be reachable from wherever the app runs.

---

## B. Remote recorder — CP Plus "Auto Connect"

Use this when the recorder has no public address (home/office internet behind carrier NAT). The
recorder dials **into** our server.

### B1. On the recorder (CP Plus web page)
**Network → Auto Connect** (names vary slightly by firmware):

![CP Plus Auto Connect](images/cpplus-autoconnect.png)

| Field | Value |
|---|---|
| Enable | on |
| Server Address | our server's **public** address (e.g. `test8.logimeter.com` or its IP) |
| Port | the Auto Connect port the server listens on (e.g. `7000`) |
| Sub-Device / Registration ID | a unique ID for this recorder, e.g. `NVR001` |

> The Server Address must be a **public** address the recorder can reach over the internet. A private
> `192.168.x.x` address will stay **Offline** — that just means the recorder cannot reach the server.

### B2. In the app
Press **+ Add**:

- **Brand:** CP Plus / Dahua (private protocol)
- **IP address:** leave empty
- **Registration ID:** the same ID as on the recorder (`NVR001`)
- **Username / password:** a user on the recorder

**Save.** (Save it **before** the recorder dials in, so the server has the credentials ready.) When
the recorder registers, it shows up with its cameras and status. **Test connection** then works over
the dialed-in session.

### B3. Confirming it connected
On the server, the app logs a line like `Auto Connect: "NVR001" … registered and logged in.` If you
only see `unknown device "NVR001"`, the recorder reached the server but no recorder with that ID is
saved yet — do step B2.

---

## C. Remote recorder — Hikvision "ISUP"

Hikvision's equivalent of Auto Connect is **ISUP** (formerly EHome), under **Configuration → Network
→ Advanced → Platform Access**.

![Hikvision Platform Access modes](images/hik-platform-dropdown.png)

Two things to know first:

- On many Hikvision firmwares the mode is **ISUP *or* Hik-Connect, one at a time** — switching to
  ISUP turns Hik-Connect (and the phone app) off until you switch back.

  ![Hik-Connect mode](images/hik-platform-hikconnect.png)

- ISUP uses a **device ID** (from the serial number) and an **encryption key you set**, and a
  different port (7660) and handshake from CP Plus.

  ![ISUP settings](images/hik-platform-isup.png)

The app speaks ISUP through the **ISUP gateway**, a separate container next to the app (see
[`../../isup-gateway/README.md`](../../isup-gateway/README.md)). Remote Hikvision recorders get the
camera list, status, pictures and **live video**, from any network.

A recorder over ISUP has **no user name or password in the app**. It proves who it is with its
**ISUP key**, which works like a password. Each recorder has its own key.

### C1. In the app

1. **+ Add** → **At another site** → brand **Hikvision, Prama or HiLook**.
2. **Recorder ID**: pick an ID, for example the serial number (letters, numbers, `-` and `_`).
3. **ISUP key**: type one (8 to 32 characters, no spaces; some recorders take 12 at most), or press **Make a key**. Keep it
   for the next step.
4. **Continue**, give it a name, **Save recorder**. The dialog lists the settings for the recorder.

No server file needs editing: the app hands the key to the ISUP gateway within seconds.

### C2. On the recorder

1. Configuration → Network → Advanced → **Platform Access**.
2. Mode **ISUP**, version **5.0**, tick **Enable**.
3. Server address: the server's public address. Port: **7660**.
4. **Device ID**: the Recorder ID from C1.
5. **ISUP key** (some firmwares say encryption key): the same key as in C1. Save. The recorder may
   reboot.

### C3. Confirming it connected

Within a minute the recorder's Platform Access page shows **Online**, and the app shows its
cameras, which play live. `docker logs isup-gateway` shows `registration: <Device ID> checked
against its own key` and `device online: <Device ID>`.

If it shows `registration refused: <Device ID> has no ISUP key`, the Recorder ID in the app and the
Device ID on the recorder differ. A wrong key shows as the recorder staying **Offline**: type the
same key again on both sides (to change a saved key, edit the recorder in the app; an empty key
field keeps the saved one).

Older setups may use one shared key for every recorder (`ISUP_KEY` in the gateway's settings).
That still works for recorders that have no key of their own in the app.

On the same network, Hikvision recorders also work without the gateway through the
**Hikvision / Prama** brand (section A) — ISAPI is always on:

![Hikvision integration protocols](images/hik-integration-protocol.png)

![Hikvision system info](images/hik-system-info.png)

---

## D. Running the server (for the remote modes)

The recorder can only dial in if the app runs where it can be reached. See
[../README.md → "Deploying on a server"](../README.md) and
[technical.md → §8](technical.md#8-the-server-deployment-in-brief):

- Run the app (Docker) on a host with a public IP.
- Expose only the **Auto Connect port** (e.g. 7000) to the internet.
- Keep the **web UI** private (localhost) and serve it behind your web server with a login.
- Point each recorder's Auto Connect / ISUP at that host and port.
- For Hikvision: also run the ISUP gateway and expose 7660 (TCP and UDP) and 7661 (TCP).
  See [../README.md → "Run on a server"](../README.md#run-on-a-server-docker).
