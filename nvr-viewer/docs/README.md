# NVR Viewer — documentation

A web app that connects to CCTV recorders (NVRs/DVRs) and shows their cameras in the browser —
**without the manufacturer's software or cloud**. It was built to connect to a **CP Plus**
recorder whose own protocol was undocumented, and it now also handles Hikvision/Prama recorders
and reaches recorders remotely, even when they sit behind carrier NAT (no public IP at the site):
CP Plus over Auto Connect, Hikvision over ISUP (with live video) through the
[ISUP gateway](../../isup-gateway/README.md).

![The platform with a CP Plus NVR connected](images/platform-main.png)

## Read in this order

1. **[overview.md](overview.md)** — what the app does and the ways it connects, in plain language.
   Start here to understand the whole app.
2. **[how-it-connects.md](how-it-connects.md)**: how the app reaches Hikvision and CP Plus
   recorders, on the same network and at other sites. Each technical piece is explained in plain
   words and in depth, and it says which parts work for every recorder of a brand and which were
   tested on one unit.
3. **[setup-guide.md](setup-guide.md)** — step by step, with real screenshots of the recorder
   settings (CP Plus and Hikvision) and the app, for actually connecting a recorder.
4. **[technical.md](technical.md)** — the deep version: how the CP Plus protocol was reverse-
   engineered and made to work, the exact wire format, the remote (Auto Connect) architecture,
   and the design questions — why TCP, why port 7000, and why one port can't accept every brand.

## The short answers to the common questions

- **How does it connect to a CP Plus NVR?** Three ways, picked by the "Brand" you choose:
  over the recorder's web API on the local network, over its private protocol on the local
  network, or — for a remote recorder — by having the recorder **dial into our server**
  (CP Plus "Auto Connect"). See [overview.md](overview.md).
- **Will it work for every CP Plus NVR?** For the Dahua-platform CP Plus recorders that use this
  private protocol, very likely yes — the login we cracked is the standard Dahua scheme. But each
  firmware family should be confirmed once. See [technical.md → "Does this work for every CP Plus
  recorder?"](technical.md#does-this-work-for-every-cp-plus-recorder).
- **Can I add several CP Plus NVRs and see their streams?** Yes — add as many recorders as you
  like; each gets its own connection. Live video works on the local network, and for Hikvision
  recorders at other sites (ISUP); CP Plus remote video (over Auto Connect) is the one piece still
  to build. See
  [technical.md → "What works and what is left"](technical.md#what-works-today-and-what-is-left).
- **Why can't one port 7000 accept every brand (CP Plus, Hikvision, Prama…)?** Because each brand
  speaks a different language on that dial-in connection. See
  [technical.md → "Why not one listener for every brand?"](technical.md#why-not-one-listener-for-every-brand).
