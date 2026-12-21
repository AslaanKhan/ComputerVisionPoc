# Port 25001 handshake: accepted vs refused (wire capture)

Source: `pktmon` capture `nvr25001.etl` → `nvr25001.pcapng` (1213 pkts), 18 Dec 2026 ~21:27,
filtered to host 192.168.1.5 port 25001. Parsed with `analyze_pcap.py` (dependency-free).
Client PC 192.168.1.29 → NVR 192.168.1.5:25001 in all three connections.

## Conn 1 — ACCEPTED (CP Plus web plugin, live view)
- 4848 B client→server, 10844 B server→client, clean close, **no RST**.
- Client sends a 32-byte preamble, then immediately a **TLS 1.2 ClientHello**:

```
0000  ae 07 00 60 00 00 00 00 00 00 00 00 00 00 00 00   <-- 32-byte preamble
0010  00 00 00 00 00 00 00 00 04 02 00 01 00 00 2b 00
0020  16 03 01 01 2e 01 00 01 2a 03 03 ...              <-- TLS handshake (ClientHello)
```
- Server replies: `00 00 00 00 00 00` then a **TLS ServerHello + Certificate**:
  - record `16 03 03 .. 02 00 00 5a 03 03` = ServerHello, TLS 1.2
  - X.509 cert: **"CP PLUS International"**, CN = **192.168.1.5**, country CN, valid 2026-12-10 → 2056.

## Conn 2 and 3 — REFUSED (our Dahua NetSDK 3.6.1, emTLSCap=0)
- 32 B client→server (preamble only, **no TLS ClientHello follows**), 6 B back, then **RST**.

```
0000  a0 05 00 60 00 00 00 00 00 00 00 00 00 00 00 00   <-- 32-byte preamble
0010  00 00 00 00 00 00 00 00 05 02 00 01 00 00 a1 aa
      (client sends nothing further)
S2C   00 00 00 00 00 00                                 <-- 6-byte ack, then NVR RSTs
```

## Byte-level difference in the preamble
| offset | accepted (web plugin) | refused (SDK, no-TLS) |
|---|---|---|
| 0 | `ae` | `a0` |
| 1 | `07` | `05` |
| 2–3 | `00 60` | `00 60` |
| 4–23 | zeros | zeros |
| 24 | `04` | `05` |
| 25–29 | `02 00 01 00 00` | `02 00 01 00 00` |
| 30–31 | `2b 00` | `a1 aa` |
| 32+ | **TLS 1.2 ClientHello** | (nothing) |

## Reading
- **High confidence:** the accepted login on 25001 is **TLS-wrapped** (real TLS 1.2, device presents a "CP PLUS International" certificate). The refused path sends a plaintext-login preamble and no TLS; the NVR acks 6 bytes and resets.
- **Medium confidence:** preamble byte[0] (`ae` vs `a0`) selects the login transport/variant — the accepted value announces TLS, the SDK's default announces plaintext.
- Reconciles F8 (a bare ClientHello with no preamble got no reply — the NVR waits for the 32-byte preamble first) and F19/E2 (forced-TLS mode 2 was dropped in 6 ms — that specific SDK TLS variant is still not the one the firmware accepts).
