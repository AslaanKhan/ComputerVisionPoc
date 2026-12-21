# CP Plus NVR private-protocol login + API (reverse-engineered, working)

Device: CP-UNR-4K2041-V4, firmware 1.00.14.00.R, port **25001**. Verified end-to-end in
pure Node against the live NVR (no SDK, no CP Plus software). Reference client:
[cpplus_client.js](cpplus_client.js). Derived from our own MITM capture of KVMS Pro on our
own machine (`mitm/capture.log`).

## Transport

1. **TCP connect** to `<nvr>:25001`.
2. **Send the 32-byte `ae` preamble in plaintext** (this is what the stock Dahua SDK cannot do, and why it failed):
   ```
   ae 07 00 60  00*20  04 02 00 01 00 00 2b 00
   ```
   (KVMS used `…05 02 00 01 00 00 2b 00`; byte 24 = 04 or 05 both work.)
3. NVR replies with a 32-byte `be 00 00 78 …` header (payload length 0). Consume it (an optional 6-byte all-zero ack may precede it).
4. **TLS 1.2 handshake** as the client (NVR presents a self-signed "CP PLUS International" cert; do not verify it). All subsequent bytes are inside TLS.
   - Works identically over the **Auto Connect** inbound socket (NVR dials your `:7000`); there you are the listener and send the preamble over that socket.

## Framing (inside TLS)

Every message = **32-byte header + payload**, payload length at **offset 4 (uint32 LE)**.
- Binary login frames: command `ae 05 00 60`.
- JSON-RPC frames: command `f6 00 00 00`, with `len@4`, request-id@8, `len@16`, session@24 (all uint32 LE); payload is JSON.
- Responses mirror this (`be…`, `b4…`, `f6…`), length at offset 4.

## Login (binary, inside TLS)

1. **Realm request** — send `ae 05 00 60 | 00000000 | 00*16 | 05 02 00 01 | 00 00 2b 00` (no body).
2. NVR replies (text body): `Realm:Login to <realm>\r\nRandom:<random>\r\n\r\n`.
   - `realm` = the whole string after `Realm:` (i.e. **including** the literal `Login to `).
   - `random` = the string after `Random:`.
3. **Compute the hash** (uppercase hex throughout):
   ```
   gen2 = MD5( user + ":" + realm + ":" + password )              # realm includes "Login to "
   H1   = MD5( user + ":" + random + ":" + gen2 )
   H2   = MD5( user + ":" + random + ":" + gen1(password) )
   HASH = H1 + H2                                                  # 64 hex chars
   gen1(pw): d = MD5(pw) (raw 16 bytes); take pairs (d[0]+d[1])%62 … (d[14]+d[15])%62,
             map each through "0-9A-Za-z" (62 chars) -> 8-char string
   body = user + "&&" + HASH
   ```
4. **Login submit** — send `ae 05 00 60 | <len(body) LE> | 00*16 | 05 02 00 08 | 00 00 2b 00` + `body`.
5. NVR reply header: **offset 8–9 == `00 08` means SUCCESS** (`01 00` = auth failed, tries in bytes 28–31). **Session id = header[16:20] (uint32 LE)** — reuse it in every later frame (header offset 24) and in each JSON body `"session"`.

## API (JSON-RPC inside TLS, after login)

Each request: `f6` frame wrapping `{"method":…,"params":…,"id":<n>,"session":<session>}` (ids increment). Verified calls:

| Purpose | method / params |
|---|---|
| Hardware version | `magicBox.getHardwareVersion`, params null |
| Product definition | `magicBox.getProductDefinition`, `{ "name": null }` |
| Channel inputs | `LogicDeviceManager.getVideoChannelsInfo`, `{ "type": "Input" }` |
| Camera connect state | `LogicDeviceManager.getCameraState`, `{ "uniqueChannels": [0,1,2,3] }` |
| Remote-camera config | `configManager.getConfig`, `{ "name": "RemoteChannel" }` |
| keepAlive | `global.keepAlive` style; KVMS also uses per-service `factory.instance` singletons |

Observed on this device: 4 channels; ch0–2 `Unconnect`, ch3 `Empty` (camera-side faults, F18).

## Still to do for full product

- **keepAlive loop** to hold the session (send periodically; interval from the device).
- **Live video**: either RTSP on 554 (works on LAN, F18) or the private-protocol realmonitor
  (`RealPlay`-equivalent) over this channel — not yet reverse-engineered; RTSP is the simpler path.
- Fold this into `nvr-viewer` as a driver (transport + login + RPC), keyed off the preamble+TLS.

## Security / handling notes

- Credentials are only ever sent as the salted `H1+H2` hash; keep real passwords out of source and logs.
- `mitm/capture.log` contains a decrypted session (hash, realm/random) — it lives in the scratchpad; delete if you want it gone.
- The self-signed relay cert (`mitm/cert.pem`,`key.pem`) was only used locally to capture; not needed at runtime.
