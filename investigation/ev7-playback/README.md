# E-V7: how Dahua's NetSDK does recordings search, playback, download and talk over Auto Connect

Date: 21 Dec 2026. Step 0.6(ii) of `../parity-plan.md`.

**Zero contact with any recorder.** Everything ran on 127.0.0.1:
- The licensed Dahua NetSDK (Python package, `dhnetsdk.dll` 3.6.1.92777) acted as the auto-register platform. It listened on 127.0.0.1:17000, never on 7000.
- `fake_recorder7.mjs` played the recorder.
- We only called public `CLIENT_*` functions and read the traffic. Nothing was decompiled or disassembled.
- Credentials were dummies (`fakeuser`), and salts are masked in the logs.

## Files

| File | What |
|---|---|
| `sdk_platform7.py` | The NetSDK as the platform: `ListenServer` → `SERVER_CONN` login → one action (`query`, `find`, `play`, `download`, `dlfile`, `talk`) |
| `fake_recorder7.mjs` | The E-V6 fake plus a reply table. Every reply is tagged `[CAPTURED]` (our own KVMS capture of our NVR), `[REAL-EV5]` (a format the real recorder sent in E-V5/E-V6) or **`[GUESS]`** (made up so the SDK goes on) |
| `run7.sh <tag> <action> [fake-seconds]` | Runs one pair. Output goes to `runs/` (not committed) |

Env: `TLS=0..4` (emTLSCap), `PLAY_CH`, `PLAY_STEPS`, `TALK_SEND=1`, and for the fake `NO_GUESS=f4ok,…`, `NO_FILES=1`, `MEDIA_FRAMES`, `PRE_REPLY_CMD`.

Runs behind the findings below (logs in `runs/`, kept locally):

| Run | Contents |
|---|---|
| q2 | QueryRecordFile |
| f1 | FindFileEx |
| p1 | Playback with every control |
| pv1 | Playback, no replies to PlayBack.* |
| pv2 | Playback, no files found |
| pt2 | Playback with emTLSCap 2 |
| pc2 | Playback on channel 2 |
| pdisk | Field mapping |
| d1 | Download by time |
| df1 | Download by file |
| t1, t2 | Talk; t2 also sends audio |

---

## 0. Summary

| Feature | Recorder dials back (RegSubLink)? | Control messages (all on the **main** session) | What the fake had to answer |
|---|---|---|---|
| Recordings search (`QueryRecordFile`, `FindFileEx`) | **No.** Search is JSON-RPC (`f6`) only | `mediaFileFind.factory.create` → `findFile` → `findNextFile(s)` → `close` → `destroy` (+ `getCount` for FindFileEx) | Object id, `true`, a `{found, infos}` list. **All reply shapes are GUESSES** |
| Playback by time | **Yes, the same as live**: RegSubLink → plaintext `b4` → AckSubChannel (`Encrypt:0`, or `Encrypt:1` + TLS) | First a file search, then the f4 `PlayBack.Stop` + `PlayBack.General`. Controls: `PlayBack.Pause`, `PlayBack.CtlSpeed`, `PlayBack.Offset`. Stop: `PlayBack.Stop` + `DeleteObject ControlConnection.Passive` | RegSubLink reply (REAL-EV5) and AckSubChannel OK (REAL-EV5); a search result with ≥1 file. **The SDK sends PlayBack.\* without waiting for any reply** |
| Download (by time / by file) | **Yes**, the same as playback | `PlayBack.Stop` + **`PlayBack.download`**, then `PlayBack.Stop` + DeleteObject | Same as playback |
| Talk | **Yes**, the same dial-back | `a4` query type 10 (unanswered), then `Talk.General State:1`. Audio goes out on the sub-link as `0x1d` frames. Stop: `Talk.General State:0` + DeleteObject | RegSubLink + Ack. The `a4` type-10 reply is unknown (the SDK waited 0.5 s, then used defaults) |

**Channel numbering differs by message.** The SDK channel index 0 becomes:
- `Channel:0` in mediaFileFind (0-based);
- **`channel:1` in every `PlayBack.*`** (1-based; checked with ch 2 → `channel:3`);
- `Channel:0` in Talk.General.

(Monitor.General is 0-based: `channel:0`.)

---

## 1. Common framing

These match what the app already does (`nvr-viewer/src/cpplus/f4.js`, `sub-links.js`):

- **SDK → recorder f4 header:** `f4 00 00 00 <payload len u32 LE> 00…` (32 bytes).
  - The body is `Key:Value\r\n` lines.
  - Most bodies end with an empty line. Two do not: `PlayBack.General` and `PlayBack.download` end right after their last field.
- **Recorder → SDK f4 header (the fake):** `f4 00 00 78 <len> …`, the E-V5 real format.
- **`TransactionID`:**
  - The session-level requests count up (RegSubLink 39, DeleteObject 41).
  - **`PlayBack.Stop` and `PlayBack.General` share the same TransactionID** (40 in every run).
  - Every later control (`Pause`, `CtlSpeed`, `Offset`, the final `Stop`) uses **`TransactionID:0`**.
- **f6 JSON-RPC:** same as today: `{"id","method","object"?,"params","session"}`. The SDK's ids are not sequential. That doesn't matter, because replies are matched by id.
- **Login burst:** unchanged from E-V4/E-V6. Nothing new is sent at login for these features.
  - The SDK fetches `global.getCaps` (params `""`) next to the first `mediaFileFind.factory.create`. The fake answered with an error, and the SDK didn't care.

---

## 2. Recordings search

### 2.1 Sequence (`CLIENT_QueryRecordFile`, ch 0, type ALL, 00:00–23:59)

All requests go on the main session as `f6`:

```
→ mediaFileFind.factory.create            params:null
← result:<objectId>                                         [GUESS: a number, as magicBox.factory.instance returns]
→ global.getCaps                          params:""         (sent in parallel; ignored)
→ mediaFileFind.findFile   object:<id>    params:{condition:{Channel:0, StartTime:"2026-12-20 00:00:00",
                                                  EndTime:"2026-12-20 23:59:59", Flags:["*"], Types:["dav"]}}
← result:true                                               [GUESS]
→ mediaFileFind.listMethod                params:null       (only the first time per login)
← params:{method:[…]}                                       [GUESS]
→ mediaFileFind.findNextFile  object:<id> params:{count:32, object:<id>, this:<id>}
← params:{found:N, infos:[…]}                               [GUESS, shape below]
   (repeats until found < count)
→ mediaFileFind.close      object:<id>    params:{this:<id>}
← result:true                                               [GUESS]
→ mediaFileFind.destroy    object:<id>    params:null
← result:true                                               [GUESS]
```

What changes the sequence:

- **Type filter.** `EM_QUERY_RECORD_TYPE.MOTION_DETECT` gives a condition of `{Channel, StartTime, EndTime, Events:["VideoMotion"], Flags:["Event"], Types:["dav"]}`. ALL gives `Flags:["*"]`, with no Events.
- **The `listMethod` reply decides the paging method and the cleanup:**
  - When `listMethod` returned a list that includes `findNextFile`, the SDK used **`findNextFile`** and then called **`destroy`** after `close`.
  - When `listMethod` returned `true` with no list (run q1), it used **`findNextFiles`** (plural) with the same params, and sent **no `destroy`**.
  - So the real recorder's `mediaFileFind.listMethod` answer matters. It is a harmless read; observe it (§6).
- **`CLIENT_FindFileEx`** (FILE_QUERY_FILE, dav, main stream) runs the same sequence with three differences:
  - the condition adds `VideoStream:"Main"`;
  - it adds `mediaFileFind.getCount object:<id> params:null` → `params:{count:N}` [GUESS] for `CLIENT_GetTotalFileCount`;
  - pages use the caller's count (4).
  - The login burst's `system.listMethod` is also re-read once.

### 2.2 The guessed `infos` entry that the SDK parsed correctly

```json
{"Channel":0,"StartTime":"2026-12-20 10:00:00","EndTime":"2026-12-20 10:59:59","Type":"dav",
 "Events":["Timing"],"Flags":["Timing"],"VideoStream":"Main",
 "FilePath":"/mnt/dvr/2026-12-20/0/dav/10/10.00.00-10.59.59[R][0@0][0].dav",
 "Length":104857600,"Duration":3599,"Disk":3,"Partition":5,"Cluster":1234,"CutLength":104857600}
```

The SDK read these fields:

| Field | Read into |
|---|---|
| `Length` | `size` in KB, and download progress `total` |
| `Cluster` | `startcluster`, and `ClusterNo` in playback |
| `Disk` | `driveno` / `DriveNo` |
| `Partition` | `Hint` |
| Times | start and end times |
| `FilePath` | file name |
| `VideoStream` | stream |
| `Flags` / `Events` | record type: `["Timing"]` → type 5, `["Event"]` + `VideoMotion` → type 2 |

This proves **the SDK expects these field names**. It does **not** prove that the real recorder sends exactly them. The shape follows Dahua's public `mediaFileFind` API, but it is still a guess until KVMS or the web UI shows the real reply.

---

## 3. Playback (`CLIENT_PlayBackByTimeEx2`, ch 0, 10:00:00–10:30:00)

### 3.1 Start

1. **File search first**, exactly as §2.1, with the condition time range = the play range and `Flags:["*"]`.
   - **If nothing is found, the SDK gives up** with `0x18 "There is no searched result"`. It sends no RegSubLink and no PlayBack (run pv2).
2. Main: `f4` `AddObject Dahua.Device.Network.RegSubLink.Port Use:3 IP:0.0.0.0 Port:0 Token:` → reply with `ConnectID` [REAL-EV5].
3. The recorder dials back with a plaintext `b4`: ConnectID at bytes 24–27, channel byte 28 [REAL-EV5].
4. Sub-link: `f4 GetParameterNames …ControlConnection.AckSubChannel SessionID:<main> ConnectionID:<id> Encrypt:0` → `FaultCode:OK` [REAL-EV5].
   - With `emTLSCap` 1/2 it is `Encrypt:1`, then OK, then the **SDK starts TLS 1.2 as the client**. Byte for byte this is E-V6 live (run pt2); the playback media then ran inside TLS.
5. Main, 1 ms after the Ack OK, two messages **back to back**, without waiting for replies:

```
TransactionID:40
Method:GetParameterNames
ParameterName:Dahua.Device.Network.PlayBack.Stop
channel:1
ConnectionID:777001
<blank line>

TransactionID:40
Method:GetParameterNames
ParameterName:Dahua.Device.Network.PlayBack.General
channel:1                       (1-based)
ConnectionID:777001
StartTime:2026&12&20&10&0&0     (requested start; "&"-separated, no zero padding)
EndTime:2026&12&20&10&30&0      (requested end)
DriveNo:3                       (first found file's Disk)
ClusterNo:1234                  (first found file's Cluster)
Hint:5                          (first found file's Partition)
Type:5                          (record type the SDK derived from the file's Flags/Events)
IFrames:0
IsTime:1                        (1 = play by time range)
OffLength:0
Direction:0                     (0 forward, 1 backward)
RecordStream:0                  (0 main)
cipher:RPAC-128
salt:<~512 hex chars, masked>   (no blank line after it)
```

6. The recorder sends media on the sub-link. The fake sent captured live `bc`/CPAV frames [GUESS that recorded media uses the same framing]. The SDK took them as playback data (type 0) and moved the position callback.
   - **The SDK returned success before any media arrived and before any PlayBack reply** (pv1: no replies at all, still success; position callbacks still advanced on seek).

About `cipher:RPAC-128` + `salt`:
- The SDK adds them to Monitor.General too (E-V6). There, KVMS sent no cipher/salt, and the app's working live code sends none.
- The salt is presumably an RSA-wrapped key for media encryption (the login reply advertises `MediaEncrypt:2`). The fake ignored it and sent plaintext media; the SDK played it.
- **Recommendation:** for the app, start without cipher/salt, as live does, and confirm in the KVMS capture.

### 3.2 Controls (main session, `TransactionID:0`, `channel:1 ConnectionID:<id>` in every one)

| SDK call | f4 `ParameterName` | Extra fields |
|---|---|---|
| `PausePlayBack(h, 1)` (pause) | `Dahua.Device.Network.PlayBack.Pause` | **`Pause:0`** |
| `PausePlayBack(h, 0)` (resume) | `…PlayBack.Pause` | **`Pause:1`** |
| `FastPlayBack` (1→2×) | `…PlayBack.CtlSpeed` | `speed:2 speedMode:0 position:0` |
| `FastPlayBack` again (4×) | `…PlayBack.CtlSpeed` | `speed:4 speedMode:0 position:0` |
| `NormalPlayBack` | `…PlayBack.CtlSpeed` | `speed:1 speedMode:0 position:0` |
| `SlowPlayBack` (½×) | `…PlayBack.CtlSpeed` | `speed:2 speedMode:1 position:0` (mode 1 = slow, so 1/speed) |
| `SetPlayBackSpeedEx(2.0)` | `…PlayBack.CtlSpeed` | `speed:0 speedDouble:2.000000 speedMode:0 position:0` |
| `SetPlayBackSpeedEx(1.0)` | `…PlayBack.CtlSpeed` | `speed:0 speedDouble:1.000000 speedMode:0 position:0` |
| `SeekPlayBack(h, 600 s, -1)` | `Pause:0` → `…PlayBack.Offset` → `Pause:1` | Offset: `OffsetType:1 Length:600 StreamMode:0` (offset in seconds from the play start) |
| `PlayBackControlDirection(h, 1)` (reverse) | `…PlayBack.CtlSpeed` | `speed:-1 speedMode:0 position:0` |
| `PlayBackControlDirection(h, 0)` | `…PlayBack.CtlSpeed` | `speed:1 speedMode:0 position:0` |
| `StopPlayBack` | `…PlayBack.Stop`, then `DeleteObject …ControlConnection.Passive ConnectionID:<id>` (TransactionID 41) | – |

Notes:
- **`Pause:0` means pause and `Pause:1` means play.** This is the reverse of what the name suggests, and it was the same in every run.
- A seek while paused (pv1) sent `Offset` with no surrounding `Pause` pair.
- After the DeleteObject the SDK closed the sub-link socket itself.
- The SDK **never waited for replies** to any `PlayBack.*` message. The fake's replies (`GetParameterNamesResponse … FaultCode:OK`, echoing TransactionID, ParameterName and ConnectionID) are **[GUESS]**. The real recorder's replies, if it sends any, must be seen in KVMS.

---

## 4. Download

### 4.1 `CLIENT_DownloadByTimeEx` (ch 0, type ALL, 10:00:00–10:05:00)

The sequence is identical to playback (file search → RegSubLink → dial-back → AckSubChannel → `PlayBack.Stop`), except that the start message is:

```
TransactionID:40
Method:GetParameterNames
ParameterName:Dahua.Device.Network.PlayBack.download        (lower-case "download")
channel:1
ConnectionID:777001
StartTime:2026&12&20&10&0&0
EndTime:2026&12&20&10&5&0
DriveNo:<Disk>
ClusterNo:<Cluster>
Hint:<Partition>
Type:<record type>
IsTime:1
OffLength:0
RecordStream:0
Ukey:                          (empty; no blank line after it)
```

Differences from `PlayBack.General`:
- there is no `IFrames`, `Direction`, `cipher` or `salt`;
- there is an empty `Ukey`.

The data arrived as playback data. Progress used `total = Length / 1024`.

`StopDownload` sent `PlayBack.Stop` (TransactionID 0), then `DeleteObject …Passive`.

### 4.2 `CLIENT_DownloadByRecordFileEx` (one file from QueryRecordFile)

- There is no new search: it uses the given `NET_RECORDFILE_INFO`.
- It sends the same `PlayBack.download`, with **`IsTime:0`**, the file's own start/end times, and that file's `ClusterNo`/`Type` (here `ClusterNo:1235 Type:2`).

---

## 5. Talk (`CLIENT_StartTalkEx`, opening sequence only)

```
→ (main) a4 00 00 00 | 00000000 | 0a 00…          binary query type 10. The fake had no reply.
                                                   The SDK waited ~510 ms, then went on.
→ (main) f4 AddObject …RegSubLink.Port Use:3 IP:0.0.0.0 Port:0 Token:
← ConnectID                                                                 [REAL-EV5]
   dial-back b4 → AckSubChannel Encrypt:0 → OK                              [REAL-EV5]
→ (main) f4
   TransactionID:6
   Method:GetParameterNames
   ParameterName:Dahua.Device.Network.Talk.General
   Channel:0
   EncodeFormat:1
   Depth:8
   Frequency:8000
   State:1
   ConnectionID:777001
   TalkMode:0
   Type:0
← (fake) GetParameterNamesResponse FaultCode:OK                             [GUESS]
```

- **Outgoing audio** (`CLIENT_TalkSendData`, 320 bytes of silence) goes **on the sub-link**, one frame per call:
  `1d 00 00 00 | 40 01 00 00 (len 320) | 02 08 00 00 | 00 01 00 00 | 00 40 1f 00 | 00…`, then the raw bytes.
  - Probable meaning [GUESS]: byte 9 = depth 8, byte 13 = EncodeFormat 1, bytes 17–18 = 8000 Hz (LE).
- **Stop:** `Talk.General` with `Channel:0 EncodeFormat:1 Depth:0 Frequency:0 State:0 ConnectionID TalkMode:0` (TransactionID 7), then `DeleteObject …Passive` (TransactionID 8).
- `EncodeFormat:1 / 8 bit / 8000 Hz` are **the SDK's defaults after the unanswered `a4` type-10 query**.
  - With the real recorder, the SDK (and KVMS) will probably pick the format from that reply, for example G.711.
  - The `b4` type-10 reply format is unknown. We did **not** guess one.
- Audio from the recorder to us was not tested: the fake sent no audio.

---

## 6. Confirmed vs guessed, and what KVMS must show

**Confirmed (observed from the official SDK, independent of the fake's guesses):**
- Every request the platform sends: names, field order, values, channel bases and TransactionID use.
- That search is RPC-only on the main session.
- That playback, download and talk each get their **own RegSubLink dial-back**, exactly like live.
- That the encrypted sub-link (Encrypt:1 + TLS) works for playback.
- That playback needs a found file (DriveNo/ClusterNo/Hint/Type come from it).
- That the SDK doesn't wait for replies to `PlayBack.*`.
- The `0x1d` audio-out framing.

**Guessed in the fake (must be confirmed before the app relies on them):**
1. Every `mediaFileFind.*` reply shape: object id, `findFile` true, `{found, infos}` and its field names, `getCount {count}`, the `listMethod` list.
2. Whether, and how, the real recorder answers `PlayBack.Stop/General/Pause/CtlSpeed/Offset/download` and `Talk.General`.
3. That recorded media uses the same `bc`/CPAV framing as live, and how end-of-file or end-of-range is signalled. The fake just stopped sending.
4. The reply to the `a4` type-10 query (talk formats).
5. Whether the recorder needs the SDK's `cipher:RPAC-128` + `salt` on `PlayBack.General`. KVMS live didn't send them.

**What to capture with KVMS through `mitm/relay.mjs` (direct LAN mode; one sitting):**
- Search one day on one camera, then repeat with the motion/event filter. Capture the `mediaFileFind.*` replies, especially `findNextFile` `infos`, `listMethod` and `getCount`.
- Play from a time → pause → resume → 2× → 4× → ½× → seek on the timeline → stop. Capture:
  - the replies to each `PlayBack.*`;
  - whether KVMS sends `cipher`/`salt`;
  - the media frames and what marks the end of a range.
- Download a 1-minute clip, by time and by file. Capture `PlayBack.download` and its end signal.
- Press the talk button for 5 s (speak nothing). Capture the `a4` type-10 reply, `Talk.General` with the real format, and the direction and framing of the audio frames.
- Note: KVMS uses direct mode. Its media connection will be `AddObject ControlConnection.Passive` + a new TCP connection, not RegSubLink.
  - Based on live (P1 vs E-V5), the main-session messages should be the same.
  - For Auto Connect, the app swaps that step for RegSubLink, as shown above.

## 7. How to run

```
bash run7.sh p1 play 60          # PLAY_STEPS=0,9 to run only pause and seek; PLAY_CH=2
bash run7.sh q2 query 25
TLS=2 bash run7.sh pt2 play 35   # encrypted sub-link variant
NO_GUESS=f4ok bash run7.sh pv1 play 40
TALK_SEND=1 MEDIA_FRAMES=0 bash run7.sh t2 talk 30
```

- Set `PYTHONIOENCODING=utf-8` for TLS runs: the wrapper prints Chinese error text.
- Downloads are written to `out/` (`*.dav`, git-ignored; delete after use).
