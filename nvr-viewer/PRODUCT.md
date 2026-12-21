# Product

<!-- impeccable:product-schema 1 -->

> Written by an agent from the project's code, README and the owner's requests, without an interview
> round (no question channel was available). Facts marked *(inferred)* need the owner's confirmation.

## Platform

web

## Users

- Security and office staff who watch cameras every day and are not technical. *(inferred from the app's copy and the owner's brief)*
- The owner and installers, who add recorders, check health and use the technical tools ("Show technical tools").

## Product Purpose

One place to watch, review and understand the cameras of several CCTV recorders (CP Plus/Dahua and
Hikvision), on the local network or connected from other sites (CP Plus Auto Connect, Hikvision ISUP).
Success: staff see every camera that matters, know at once what is broken, and can find what happened.

## Positioning

Works with the recorders a business already has, across brands and sites, in a browser, with the
behaviour of professional VMS apps (home overview, live wall, recordings, AI lab) and plain-language copy.

## Operating Context

- Used daily on office PCs and tablets; a wall may run for hours, sometimes in full screen.
- Deployed on test8 (https://test8.logimeter.com/nvr/). A local lab server (tools/lab/dev-server.js,
  http://127.0.0.1:8795/nvr/) adds the AI lab: findings (faces, people), unattended watching and recording,
  replay, camera map and a test set (mark/score).

## Capabilities and Constraints

- Sections: Home, Live, Recordings, AI Lab, Settings, Status & help.
- The AI lab exists only on the local lab server and must not appear on test8 for now.
- Vanilla ES modules, no frameworks, no new npm dependencies; Node 24 server.
- A wrong password repeated can lock a recorder user for about 30 minutes: never retry logins in loops.

## Brand Commitments

- Name: NVR Viewer. Dark by default (a CCTV wall is easier to watch on a dark surround), graphite neutrals,
  one safety-orange accent; status colours only where they report real state.

## Product Principles

1. Video first: chrome never takes room the cameras need.
2. Say what is wrong and what to do, in plain words.
3. Never strain the recorders: send only video someone is looking at.
4. Familiar, consistent controls over novelty.

## Accessibility & Inclusion

Keyboard operable throughout, visible focus, ARIA landmarks; usable from desktop down to tablet width.
