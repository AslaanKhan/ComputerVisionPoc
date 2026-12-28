# NVR VM (AWS EC2, 3.110.37.141): what our NVR platform has put on the server

This file lists everything our NVR platform has added to the VM, so it can be run, updated, backed up and removed cleanly. **Update the change log (section 9) before and after every change on the VM.** The VM is dedicated to the NVR platform; unlike test8, nothing else runs on it.

## 1. Server and method

- **Server:** AWS EC2, ap-south-1, hostname `ip-172-31-6-140`, Ubuntu 26.04.1 LTS, 4 vCPU, 8 GB RAM, no swap, 30 GB root disk (28 GB filesystem).
- **Addresses:** public 3.110.37.141, private 172.31.6.140. The public IP is **not an Elastic IP**: it changes if the instance is stopped and started. It is kept in **one value**, `PUBLIC_ADDRESS` in `/opt/nvr-platform/.env` (section 5).
- **Login:** `ssh -i ~/.ssh/poc.pem ubuntu@3.110.37.141`; `ubuntu` has passwordless sudo. Everything of ours is owned by root.
- **Firewall:** the AWS security group is the firewall (custom TCP rules for 80, 443, 7000, 7660–7662, plus UDP 7660). ufw is installed by Ubuntu but **inactive**, and we left it that way; Docker-published ports bypass ufw anyway.
- **Secrets are not in this file.** It holds no tokens, keys, passwords, env values or password hashes. Files with secrets are listed by path, owner and mode only.
- **Where the files came from:**
  - stack files (non-secret): `C:\Users\arsla\Desktop\New folder\deploy\nvr-platform\` (compose.yaml, Caddyfile, env.example);
  - secrets and seed data: copied read-only from test8 on 2026-12-21 10:35 UTC into `C:\Users\arsla\Desktop\New folder\deploy-backup\test8-20261221T103545Z\` (ACL: current user only), then streamed over SSH straight into root-owned 600 files. Checksums were compared at each hop, nothing was printed.

## 2. Inventory: everything that is ours

| # | Type | Name / path | Purpose | Notes |
|---|------|-------------|---------|-------|
| K1 | apt packages | docker-ce 5:29.10.2, docker-ce-cli 5:29.10.2, containerd.io 2.4.3, docker-buildx-plugin 0.39.1, docker-compose-plugin 5.8.1 (Compose v5.8.1), docker-ce-rootless-extras 5:29.10.2, pigz | Docker Engine | From Docker's official apt repo (`resolute` suite). apt pulled in only `pigz` as an extra dependency. |
| K2 | apt repo + key | `/etc/apt/sources.list.d/docker.sources`, `/etc/apt/keyrings/docker.asc` | Docker's repo | Key fingerprint checked: 9DC8 5822 9FC7 DD38 854A E2D8 8D81 803C 0EBF CD88. |
| K3 | Daemon config | `/etc/docker/daemon.json` | `log-driver: local`, `max-size 10m`, `max-file 3`; `features.containerd-snapshotter: false` | The classic overlay2 store keeps each image once (the containerd store keeps compressed + unpacked copies). |
| K4 | Group / units | group `docker` (gid from the package), units `docker.service`, `docker.socket`, `containerd.service` enabled | Created by the packages | `ubuntu` is **not** in the docker group; use `sudo docker`. |
| D1 | Directory | `/opt/nvr-platform/` (root:root 755) | The stack | `compose.yaml` (644), `Caddyfile` (644), `.env` (600; PUBLIC_ADDRESS, DOMAIN, TLS_EMAIL; not secret) |
| D2 | Directory | `/opt/nvr-platform/secrets/` (root 700) | Secrets | `gateway.env` (600: ISUP_KEY, ISUP_DEVICES, GATEWAY_TOKEN, same values as test8; ISUP_PUBLIC_IP removed because it now comes from `.env`), `isup.env` (600: NVR_APP_ISUP_GATEWAY_URL/TOKEN/PORT, same as test8), `basicauth.caddy` (600: user `nvradmin` and the same bcrypt hash as test8's htpasswd, so the password is unchanged) |
| D3 | Directory (gone) | `/opt/nvr-platform/seed/` and `/opt/nvr-platform/build/` | Seed files for the data volume; build contexts | Both deleted after use (seed files shredded). |
| C1 | Container | `nvr-viewer` | Web app, go2rtc + ffmpeg, CP Plus Auto Connect listener | Image `nvr-viewer:latest`. Publishes **only 7000/tcp**; the web port 8787 is reachable only on the `nvr-platform` network (Caddy). Env: test8's `isup.env` plus NVR_APP_BASE_PATH=/nvr, NVR_APP_ALLOWED_HOSTS=${DOMAIN}, NVR_APP_CPPLUS_VIDEO=1, NVR_APP_CPPLUS_SUBLINK_TLS=1, NVR_APP_CLIPS_MAX_GB=10, NVR_APP_RPC_CONSOLE=0; NVR_APP_PHONE_LINKS unset. mem 2 GB, pids 512, no-new-privileges, healthcheck on /nvr/api/status. |
| C2 | Container | `isup-gateway` | Hikvision ISUP 5.0 gateway | Image `isup-gateway:latest`. Publishes 7660/tcp, 7660/udp, 7661/tcp, 7662/tcp. API 8081 only on the private network. ISUP_PUBLIC_IP = `${PUBLIC_ADDRESS}`. Read-only root, cap_drop ALL, no-new-privileges, tmpfs /tmp, mem 3 GB, pids 512, TCP healthcheck on 8081. |
| C3 | Container | `nvr-caddy` | Reverse proxy, TLS, Basic Auth | Image `caddy:2-alpine` (v2.11.9). Publishes 80/tcp and 443/tcp. cap_drop ALL + NET_BIND_SERVICE, mem 256 MB. |
| I1 | Image | `nvr-viewer:latest` = `nvr-viewer:vm-20261221` (f2b28babec0d, 682 MB) | App | Built **on the VM** from the exact source tree that passed `npm test` 900/900 on the PC (per-file SHA-256 compared after upload). Contains only src/, public/, scripts/: no tools/lab, and since 2026-12-21 no AI-lab models (`.dockerignore` excludes public/vendor/ort, faces, dfine, vision; only jsqr and qrcode-generator remain). |
| I2 | Image | `isup-gateway:latest` = `isup-gateway:vm-20261221` (0052f8e357cd, 560 MB) | Gateway | Built **on the VM** from the same isup-gateway source as the PC's `isup-gateway:playback-local` (includes playback; per-file SHA-256 compared). **Contains Hikvision SDK binaries: never push it to a registry.** The build context was deleted and the build cache pruned afterwards. |
| I3 | Image | `caddy:2-alpine` (Caddy v2.11.9, sha256:003a9780…836f0) | Proxy | Pulled from Docker Hub. |
| V1 | Volume | `nvr-viewer-data` → /data (created with `docker volume create`, so it has no compose labels) | nvrs.json (recorder logins, ISUP keys, CP Plus TLS pin), go2rtc.yaml, views.json, clips/ | Seeded from test8's nvrs.json and go2rtc.yaml (test8 had no views.json). **Secret content.** |
| V2 | Volume | `nvr-caddy-data` | Caddy's internal CA and certificates (later: Let's Encrypt account and certs) | Contains private keys. |
| V3 | Volume | `nvr-caddy-config` | Caddy autosave config | |
| N1 | Network | `nvr-platform` (bridge) | Private link between the three containers | |
| P1 | Host ports | 80, 443, 7000, 7660 (tcp+udp), 7661, 7662 | docker-proxy / iptables DNAT | Freed when the containers are removed. |
| F1 | iptables/nft rules | Docker-managed DNAT/forward rules | Created by Docker | Do not edit by hand; Docker removes them with the containers/network. |
| X1 | Outside the server | AWS security group rules; later the recorders' server settings | | Not changed by us; the user manages them. |

**Not added:** no users, cron jobs, systemd units of our own, ufw rules, sysctl, swap, or Apache/nginx on the host.

## 3. Reverse proxy (Caddy)

- `https://<site>/` → 302 to `/nvr/`; `/nvr` → `/nvr/`.
- `/nvr/*` → HTTP Basic Auth (`nvradmin`, same password as test8), then `reverse_proxy nvr-viewer:8787`, which keeps the browser's Host header (the app checks it) and upgrades WebSockets (go2rtc MSE under `/nvr/media/`).
- Everything else → 404 without auth. This includes `/lab-findings/stats`, so the shell never shows the AI Lab. The lab code (`tools/lab`) is not in the image at all.
- HTTP on 80 redirects to HTTPS. HTTP/3 is off (`protocols h1 h2`), so UDP 443 is not needed.
- **TLS now:** `tls internal`: Caddy's own CA issues a certificate for the bare IP. Browsers warn once ("not private"); that is expected until a domain exists. The CA root is in volume V2 at `pki/authorities/local/root.crt` if a device should trust it.

## 4. Start, stop, update, logs

```bash
cd /opt/nvr-platform
sudo docker compose up -d                 # start / apply changes to compose.yaml or .env
sudo docker compose ps                    # status and health
sudo docker compose logs --tail 100 nvr-viewer     # or isup-gateway, caddy
sudo docker compose restart caddy         # after editing Caddyfile
sudo docker compose down                  # stop everything (volumes are kept)
```

**Update the app or the gateway.** The dev PC's upload to AWS is slow (measured 0.05–0.3 MB/s; a 200 MB image took 17+ minutes and stalled at times), so the images are **built on the VM** from a checked source tree (2–20 MB) instead of shipped:

```bash
# 1. On the PC: run the tests in nvr-viewer/ (npm test must pass), then upload the build context.
ssh -i ~/.ssh/poc.pem ubuntu@3.110.37.141 'sudo install -d -m 700 /opt/nvr-platform/build/nvr-viewer'
cd nvr-viewer && tar czf - --exclude=public/vendor/ort --exclude=public/vendor/faces \
   --exclude=public/vendor/dfine --exclude=public/vendor/vision \
   Dockerfile .dockerignore package.json package-lock.json src public scripts | \
  ssh -i ~/.ssh/poc.pem ubuntu@3.110.37.141 'sudo tar xzf - -C /opt/nvr-platform/build/nvr-viewer'
#    gateway: same with  Dockerfile .dockerignore sdk src third_party  into build/isup-gateway
# 2. On the VM: build with a dated tag, switch, then remove the build context, cache and old image.
T=vm-<YYYYMMDD>; OLD=$(sudo docker image inspect nvr-viewer:latest --format '{{.Id}}')
sudo docker build -t nvr-viewer:$T -t nvr-viewer:latest /opt/nvr-platform/build/nvr-viewer
cd /opt/nvr-platform && sudo docker compose up -d nvr-viewer && sudo docker compose ps
sudo rm -rf /opt/nvr-platform/build && sudo docker builder prune -af
sudo docker rmi nvr-viewer:vm-<previous>  ||  true      # once the new one is healthy
sudo docker image ls; df -h /
```

Rollback: keep the previous tag until the new one is checked; then `sudo docker tag nvr-viewer:vm-<previous> nvr-viewer:latest && sudo docker compose up -d nvr-viewer`.

Shipping a PC-built image also works when the upload is fast: `docker save --platform linux/amd64 <img> | xz -T0 -6 | ssh … 'unxz | sudo docker load'` (never stage tarballs on the VM).

**Update Caddy:** `sudo docker compose pull caddy && sudo docker compose up -d caddy && sudo docker image prune -f` (only our images are on this VM, so a dangling-image prune is safe here, unlike test8).

## 5. Change the public address, or switch to a real certificate

**New public IP (e.g. Elastic IP or a new instance):** edit one line, then apply:

```bash
sudo sed -i 's/^PUBLIC_ADDRESS=.*/PUBLIC_ADDRESS=<new ip>/' /opt/nvr-platform/.env
cd /opt/nvr-platform && sudo docker compose up -d
```

This updates what the ISUP gateway tells the Hikvision recorder (ISUP_PUBLIC_IP) and Caddy's site address. The recorders' own server settings must then be changed to the new address too.

**Domain + Let's Encrypt (one step, once the DNS A record points at the VM and 80/443 are open):**

```bash
sudo sed -i 's/^DOMAIN=.*/DOMAIN=nvr.example.com/; s/^TLS_EMAIL=.*/TLS_EMAIL=you@example.com/' /opt/nvr-platform/.env
cd /opt/nvr-platform && sudo docker compose up -d
sudo docker compose logs -f caddy      # look for "certificate obtained successfully"
```

That makes Caddy serve the domain with a Let's Encrypt certificate (HTTP-01 on port 80, renewed automatically) and adds the domain to NVR_APP_ALLOWED_HOSTS. After it: open `https://nvr.example.com/nvr/`. To go back, empty both values and run `up -d` again. Recorders can be pointed at the domain name for CP Plus Auto Connect; for Hikvision ISUP keep using the IP unless the recorder accepts a name.

## 6. Backup

```bash
ts=$(date -u +%Y%m%dT%H%M%SZ); B=/root/nvr-backup-$ts
sudo install -d -m 700 "$B"
sudo tar czf "$B/nvr-viewer-data.tgz" -C /var/lib/docker/volumes/nvr-viewer-data/_data --exclude=./clips .
sudo tar czf "$B/nvr-caddy-data.tgz"  -C /var/lib/docker/volumes/nvr-caddy-data/_data .
sudo tar czf "$B/opt.tgz" -C /opt nvr-platform
# copy off the box over SSH (secrets: keep it in a user-only folder on the PC), then delete it on the VM
ssh -i ~/.ssh/poc.pem ubuntu@3.110.37.141 "sudo tar cf - -C /root nvr-backup-$ts" > nvr-backup-$ts.tar
ssh -i ~/.ssh/poc.pem ubuntu@3.110.37.141 "sudo rm -rf /root/nvr-backup-$ts"
```

Restore = recreate the volume, untar into `_data`, put `/opt/nvr-platform` back, `docker compose up -d`. Clips are excluded (they are large and only kept up to 10 GB).

## 7. Removal (exact, in order)

```bash
cd /opt/nvr-platform
sudo docker compose down --volumes --rmi all     # containers, network nvr-platform, volumes V2–V3, images I1–I3
sudo docker volume rm nvr-viewer-data            # V1 has no compose labels, so remove it by name
sudo docker rmi isup-gateway:vm-20261221 nvr-viewer:vm-20261221 2>/dev/null || true
sudo docker image ls; sudo docker volume ls; sudo docker network ls   # should list only bridge/host/none
sudo find /opt/nvr-platform -type f -exec shred -u {} \; ; sudo rm -rf /opt/nvr-platform
# Docker itself (only if the VM stays and Docker is not wanted):
sudo systemctl disable --now docker docker.socket containerd
sudo apt-get purge -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin docker-ce-rootless-extras
sudo apt-get autoremove -y            # removes pigz
sudo rm -rf /var/lib/docker /var/lib/containerd /etc/docker /etc/apt/sources.list.d/docker.sources /etc/apt/keyrings/docker.asc
sudo groupdel docker 2>/dev/null || true
```

Then outside the server: point the recorders elsewhere (or off), and remove the security-group rules. Terminating the instance removes everything at once.

## 8. State at deploy (2026-12-21, 11:25 UTC)

- `docker compose ps`: isup-gateway Up (healthy), nvr-viewer Up (healthy), nvr-caddy Up.
- `ss -ltnup`: 80, 443, 7000, 7660/tcp, 7660/udp, 7661, 7662 on 0.0.0.0 and [::]. 8787 and 8081 are **not** on the host.
- Through Caddy: `http://` → 308 to https; `/` → 302 `/nvr/`; `/nvr/` and `/nvr/api/status` without a login → **401** (Basic realm); a wrong password → 401; `/lab-findings/stats` → **404**.
- App on the private network: `/nvr/api/status` → success; media running; autoConnect enabled on 7000; isup enabled on 7660; rpcConsole off; phoneLinks empty. `/nvr/lab-findings/stats` and `/nvr/vendor/ort/` → 404.
- TLS: Caddy local CA, certificate SAN `IP Address:3.110.37.141` (short-lived, renewed by Caddy).
- Logs clean: gateway "public address 3.110.37.141"; app found the ISUP gateway, CP Plus video on, go2rtc running, Auto Connect on 7000. Caddy has no access log (so no Basic Auth user names are logged).
- From the dev PC: 22, 80, 443, 7000, 7660, 7661, 7662 (TCP) all reachable; `https://3.110.37.141/nvr/` → 401, `/lab-findings/stats` → 404. UDP 7660 can only be confirmed by the Hikvision registering.
- Resources idle: nvr-viewer 40 MB, gateway 32 MB, Caddy 14 MB RAM; disk 4.0 GB used of 28 GB (25 GB free). Images 1.31 GB, build cache 0.
- Clips limit 10 GB (NVR_APP_CLIPS_MAX_GB=10). The app's "1 GB free" check only refuses **new saved videos/MP4 jobs** (src/clips/mp4-jobs.js); live viewing never touches the disk check.

## 9. Change log (append on every change)

| Date (UTC) | Who | What changed | Removal step |
|---|---|---|---|
| 2026-12-21 ~10:35 | deploy agent | First target was another VM (15.252.180.171, 6.7 GB disk). Docker installed there, gateway image loaded, stack files and secrets placed, gateway started. | **Cleaned 2026-12-21 ~11:05:** containers, images and the network removed; every file in /opt/nvr-platform overwritten with `shred -u -z`, then the directory removed. No volumes had been created. Docker left installed (the user will terminate that instance). No temporary SSH keys were ever created there. |
| 2026-12-21 10:55–11:25 | deploy agent | This VM: K1–K4 (Docker from the official repo, daemon.json), D1–D2, I1–I3 (built on the VM), V1–V3, N1, C1–C3, P1, F1. Volume seeded from test8's nvrs.json and go2rtc.yaml. | Section 7 |
| 2026-12-21 | deploy agent | Dev PC: `nvr-viewer/.dockerignore` now excludes public/vendor/{ort,faces,dfine,vision} (AI-lab models, ~159 MB) so they never reach a server image. | Delete the 5 added lines |
| | | | |

## 10. Things to know

1. **No Elastic IP.** Stopping/starting the instance changes 3.110.37.141. Then: edit PUBLIC_ADDRESS (section 5) and re-point both recorders.
2. **Self-signed TLS** until a DNS name exists (section 5 has the one-step switch).
3. **test8 still runs the old platform** (read-only for us). Both recorders currently dial test8/the dev PC; the user re-points them after the DNS name is set.
4. The data in V1 is test8's as of 2026-12-21 10:35 UTC. Changes made on test8 after that are not here.


### 2026-12-21 11:48 UTC: CP Plus stream limit removed (the user's choice)
- Added `NVR_APP_CPPLUS_MAX_STREAMS: "16"` (the code's ceiling, so no practical limit) to /opt/nvr-platform/compose.yaml. The previous file is kept as `compose.yaml.bak-<UTC>`. Then ran `docker compose up -d nvr-viewer`.
- NVR001 re-registered 10 s after the restart.
- To undo: remove the line, or set it to 2, then run `docker compose up -d nvr-viewer`.

### 2026-12-21 15:05 UTC onwards: footage collection for the person-detector set (collector agent)
- **No configuration, compose, container or code change.** Access is an SSH port-forward from the dev PC to nvr-viewer:8787 on the `nvr-platform` network (`ssh -L 127.0.0.1:<port>:<container ip>:8787`); remote commands used are read-only (`docker inspect`, `docker compose logs`, `df`).
- Uses only the app's own API: Hikvision recordings search, `POST /api/nvrs/69ad3db5/exports` (MP4 export into the clips folder), `POST /api/clips/<id>/stop`, `GET …/file`, `DELETE /api/clips/<id>` right after each download; CP Plus `GET /api/nvrs/8bf6a946/snapshot/<stream>` (no file on the VM).
- **Side effect:** the first export created the empty directory `/data/clips` inside volume V1 (`nvr-viewer-data`), which did not exist before. Every exported MP4 is deleted from it after it is copied to the PC. Removal: it goes with V1 (section 7), or `sudo rm -rf /var/lib/docker/volumes/nvr-viewer-data/_data/clips` when empty.
- VM disk before: 24 GB free of 28 GB (4.5 GB used).
- Scripts: `nvr-ai-service/eval/collect/` on the PC; footage only in `nvr-lab-testset/collect/` on the PC.

## 11. Pending deploy (not applied): gateway live events and two-way talk

Built and unit-tested on the dev PC on 2026-12-21 (`isup-gateway`, see its README "Live events" and "Two-way talk"). **Nothing below has been done on the VM.** A deploy would change exactly this:

| # | What | Change | Effect while the features stay off |
|---|------|--------|-------------------------------------|
| PD1 | Image I2 `isup-gateway` | Rebuilt on the VM from the new source (new files `src/isapi.cpp events.cpp events_api.cpp alarm.cpp g711.cpp ws.cpp talk_core.cpp talk.cpp`; links `libHCISUPAlarm.so`, already in the SDK). Tag `isup-gateway:vm-<date>`, `:latest` moved; keep `vm-20261221` for rollback. Upload context as in section 4 (`Dockerfile .dockerignore sdk src third_party`). | Same behaviour as today. `/health` gains `"events":false,"talk":false`. |
| PD2 | `/opt/nvr-platform/compose.yaml` | Replaced by `deploy/nvr-platform/compose.yaml`: isup-gateway gets 4 environment lines (`ISUP_ALARM_ENABLE`, `ISUP_ALARM_MODE`, `ISUP_TALK_ENABLE`, `ISUP_TALK_DEVICES`, all from `.env`, default off) and 3 published ports `7663/tcp`, `7663/udp`, `7664/tcp`. Keep the old file as `compose.yaml.bak-<UTC>`. | Docker binds the 3 host ports (docker-proxy / DNAT, like P1); nothing listens inside the container, so a connection is refused. If no new host binding is wanted before approval, drop those 3 lines and add them when turning the features on. |
| PD3 | Container C2 | Recreated by `docker compose up -d isup-gateway`. | The Hikvision recorder drops and re-registers (about 10-60 s without its live video). nvr-viewer and Caddy are untouched. |
| PD4 | `/opt/nvr-platform/.env` | Nothing, until a feature is turned on. Then e.g. `ISUP_ALARM_ENABLE=1` (events) or `ISUP_TALK_ENABLE=1` + `ISUP_TALK_DEVICES=<recorder id>` (talk), and `docker compose up -d isup-gateway`. | – |
| PD5 | AWS security group (X1, the user's) | Only when turning on: events → inbound TCP 7663 (also UDP 7663 if `ISUP_ALARM_MODE=tcp` or `udp`); talk → inbound TCP 7664. **Never** 8081 or 8082 (internal APIs on the `nvr-platform` network). ufw stays inactive. | – |
| PD6 | Recorder (writes, need the user's approval) | Events: tick "Notify surveillance center" per event type = `PUT /ISAPI/Event/triggers/<id>` (read first with `GET /ISAPI/Event/triggers`). Talk: the first audio sent is itself the approval step; `PUT /ISAPI/System/TwoWayAudio/channels/<id>` only if the codec is not G.711. Exact bodies in the gateway README. | – |

Nothing else changes: no volume, no nvr-viewer image or settings, no Caddy change, no host package. Memory/CPU: the alarm and talk listeners are idle threads; the event ring is at most ~1000 small JSON records.

Rollback: `sudo docker tag isup-gateway:vm-20261221 isup-gateway:latest`, restore `compose.yaml.bak-<UTC>`, `sudo docker compose up -d isup-gateway`; close any security-group rules opened for PD5.
- 2026-12-21 16:48 UTC status: Hikvision playback collection still running (about 10 exports/min, ETA ~18:45 UTC). `/data/clips` holds at most the 2 exports in flight (`*.mp4.part` or `*.mp4` for a few seconds); each is deleted after download. VM disk unchanged at 24 GB free. CP Plus live collection stopped at 15:41 UTC (the user does not need it). No ISUP drop seen since 15:17 UTC.
- When the run ends, check: `sudo ls /var/lib/docker/volumes/nvr-viewer-data/_data/clips` should be empty. If a run was killed, the next run (or the app's Saved videos list) deletes the leftovers listed in `nvr-lab-testset/collect/state/playback-inflight.json` on the PC.
- 2026-12-21 20:16 UTC: tracing-simulation downloads started (`nvr-ai-service/eval/trace/trace_download.py`, after the collector's last pass ended at 20:14 UTC). App API only: 30 exports of 25 min (10 cameras x 3 windows of 21 Dec), at most 3 at once, real time (about 4 h 10 min). Each export sits in `/data/clips` as `rec_*.mp4.part`/`.mp4` while it runs and is deleted after download (`DELETE /clips/<id>`); leftovers would be listed in `nvr-lab-testset/trace-sim/state/download-inflight.json` on the PC. Nothing else on the VM changes. To be checked empty at the end.
- 2026-12-22 01:24 UTC: tracing-simulation downloads finished. In all: 29 window exports of 25 min and, because the Service area (cam 1) long playbacks loop, cam 1 as 30 s chunks every 26 s: 183 short exports (174 chunks, 9 of them retried once); 2 window exports looped (cam 1 W1, Accounts W3); all were made and deleted through the app API. Leftover exports from failed chunks were removed by the retry pass. Checked: `/var/lib/docker/volumes/nvr-viewer-data/_data/clips` is empty and the VM has 24 GB free. No other VM change.

### 2026-12-22 04:04–04:08 UTC: app deploy (user approved)
- Backup first: `/root/nvr-backup-20261222T040441Z/` (mode 700): `nvr-viewer-data.tgz` (nvrs.json, go2rtc.yaml; clips excluded) and a copy of `/opt/nvr-platform`. Remove with `sudo rm -rf /root/nvr-backup-20261222T040441Z` once the new version is accepted.
- Source: `git archive 085e91c:nvr-viewer` (committed code only, no AI-lab models), uploaded to `/opt/nvr-platform/build/nvr-viewer`, built on the VM as `nvr-viewer:vm-20261222` (= `:latest`, 683 MB), then `docker compose up -d nvr-viewer`. Healthy in 10 s; NVR001 re-registered at 04:05:55.
- Checked: `/nvr/` and `/nvr/api/status` → 401 without login; `/lab-findings/stats` → 404; inside the network `/nvr/lab-findings/stats` → 404; `/nvr/api/status` success; both recorders listed.
- Removed the build folder and build cache (485 MB). Kept `nvr-viewer:vm-20261221` for rollback. Disk 23 GB free.
- Not changed: gateway, Caddy, compose.yaml, .env, volumes, recorders. CP Plus writes stay off (`NVR_APP_CPPLUS_WRITES` not set); live alerts off.
- Rollback: `sudo docker tag nvr-viewer:vm-20261221 nvr-viewer:latest && cd /opt/nvr-platform && sudo docker compose up -d nvr-viewer`; if needed restore the data tgz into the volume.

### 2026-12-22 04:06–04:21 UTC: read-only checks on the new build (user approved)
- Access: own SSH port-forward from the PC to `nvr-viewer` (172.18.0.3:8787); stopped at the end. On the VM only `docker inspect`, `docker compose ps/logs` (filtered), `df`, `ls`.
- App API and UI only, all reads: recorder list, health, recorder-health, settings, camera-settings, calendars, day searches, `/alerts`, `/live-stats`. Nothing saved, applied, undone or restored; alerts and talk not turned on. CP Plus playback/export POSTs answered 409 (`NVR_APP_CPPLUS_PLAYBACK` not set), so nothing ran on the CP Plus.
- 3 Hikvision exports of cam 1 (21 Dec 10:00–10:10, 10:03–10:13, 10:00–10:10), one at a time, each downloaded to the PC (`nvr-lab-testset/deploy-check/`) and deleted through the app. Checked: `/var/lib/docker/volumes/nvr-viewer-data/_data/clips` empty; 23 GB free. No other VM change.

### 2026-12-22 04:25 UTC: CP Plus playback turned on (user approved), then checked 04:26–04:37 UTC
- Change (done by the coordinator): one line `NVR_APP_CPPLUS_PLAYBACK: "1"` added to nvr-viewer's environment in `/opt/nvr-platform/compose.yaml`; backup `compose.yaml.bak-20261222T042558Z`; nvr-viewer recreated at 04:25:58, NVR001 re-registered at 04:26:09. CP Plus writes stay off.
- Undo: remove that line (or restore the backup) and run `cd /opt/nvr-platform && sudo docker compose up -d nvr-viewer`.
- Checks (own SSH port-forward, stopped at the end): CP Plus playback in the browser (cam 1 on 11 Dec and 22 Dec), speeds, pause, seek; one 1-min export (cam 2, 21 Dec 11:40–11:41) downloaded to the PC (`nvr-lab-testset/deploy-check/`) and deleted through the app. No settings saved. Checked: `/var/lib/docker/volumes/nvr-viewer-data/_data/clips` empty; 23 GB free.

### 2026-12-22 07:28–07:37 UTC: CP Plus settings changes turned on (user approved), settings write test on both recorders
- **VM change:** one line `NVR_APP_CPPLUS_WRITES: "1"` added after `NVR_APP_CPPLUS_PLAYBACK` in nvr-viewer's environment in `/opt/nvr-platform/compose.yaml`; backup `compose.yaml.bak-20261222T072857Z`; `docker compose config -q` OK; nvr-viewer recreated 07:29:06, healthy 07:29:13, NVR001 re-registered 07:29:17. **Left on** so the feature can be used.
- Undo: remove that line (or restore the backup) and run `cd /opt/nvr-platform && sudo docker compose up -d nvr-viewer`.
- Recorder writes (through the app UI in a browser, own SSH port-forward to 172.18.0.3:8787, stopped at the end), only picture brightness, each put back:
  - CP Plus NVR001 camera 2 "Meeting Room 1": brightness 50 → 52 (07:30:56) → put back to 50 by the app's restore of the 07:30:26 backup (07:32:07). Read-back afterwards: all 18 parts of a fresh whole backup identical to the one taken before the test.
  - Hikvision J13218363 camera 1 "Service area": brightness 50 → 52 (07:34:03), Undo (07:34:25), 50 → 52 again (07:34:50), restore of the 07:33:28 backup (07:35:20). Fresh whole backup afterwards: all 69 parts identical to the one taken before the test.
  - No other recorder setting was written (each restore wrote exactly one part, checked by comparing backups before restoring).
- **Side effect in volume V1:** the app's own backup store `/data/settings-backups/` now exists (`8bf6a946/` 4 snapshots, `69ad3db5/` 6 snapshots + `changes.json`, 396 KB, mode 700/600; the documents may hold the recorders' own e-mail/DDNS settings). These are the app's backups list, kept on purpose. Removal: with V1, or `sudo rm -rf /var/lib/docker/volumes/nvr-viewer-data/_data/settings-backups` (the app then shows no backups).
- Temporary `/tmp/nvr-cmp.py` (a read-only backup comparer) was used and deleted. No gateway, Caddy, `.env` or other change. Both recorders online after; live video started for both (NVR001 cams 1–2, J13218363 9 cams) at 07:36–07:37.
- Known with the deployed image (vm-20261222): a CP Plus picture change reports "did not keep … putting back failed" although the recorder took it (it shows new picture values only after a few seconds), and Undo is not offered; a restore reports "differs" although it worked. Fixed on the PC (wait for the read-back), goes out with the next deploy; until then use "Back up all settings" first and restore that backup to go back.

## 12. Pending deploy (not applied): low-delay live video (WebRTC)

Built and tested on the dev PC on 2026-12-22 (nvr-viewer: `src/media/webrtc-config.js`, `src/media/rtc-presence.js`, `public/live-rtc.html`, `public/js/live-webrtc.js`, `public/js/rtc-heartbeat.js`). **Nothing below has been done on the VM, and port 8555 is not open.** It goes out with the next nvr-viewer image; until the steps below are applied the feature stays off (`/api/status` says `media.lowLatency: false`, the Settings switch "Low-delay live video" is greyed out, tiles play exactly as today).

**How it works, and why it keeps the login:** the browser's offer and answer go over the same `/nvr/media/api/ws` WebSocket as today's MSE video, behind Caddy's Basic Auth and the app's checks. Port 8555 only carries the encrypted media (DTLS-SRTP) of sessions agreed over that channel; a stranger reaching 8555 gets nothing. go2rtc's API stays on 127.0.0.1 inside the container. No outside STUN server is used (`ice_servers: []`); the public address comes from `PUBLIC_ADDRESS`. go2rtc never converts video for it: the browser only asks for WebRTC when go2rtc's own answer shows H.264, or H.265 and the browser can receive H.265 over WebRTC; otherwise the tile stays on MSE and says why. WebRTC asks for video only (asking for sound could make go2rtc start its AAC conversion), so a low-delay tile has no sound; sound plays in standard delay. Once WebRTC carries the video the tile's MSE WebSocket closes, so the page tells the app every 10 s that it still watches (`POST /nvr/api/live-presence`, behind the same login), which keeps the stream held for it like any other viewer.

| # | What | Change | Effect |
|---|------|--------|--------|
| PW1 | Image I1 `nvr-viewer` | Rebuilt as in section 4 from a commit that has the files above. | Nothing visible while NVR_APP_WEBRTC is unset. |
| PW2 | `/opt/nvr-platform/compose.yaml`, service `nvr-viewer` (backup first: `compose.yaml.bak-<UTC>`) | Add to `environment:`<br>`NVR_APP_WEBRTC: "1"`<br>`NVR_APP_WEBRTC_LISTEN: ":8555"`<br>`NVR_APP_WEBRTC_CANDIDATES: "${PUBLIC_ADDRESS}:8555"`<br>Add to `ports:`<br>`- "8555:8555/tcp"   # WebRTC media (ICE-TCP)`<br>`- "8555:8555/udp"   # WebRTC media` | go2rtc listens on 8555 tcp+udp inside the container and tells browsers `3.110.37.141:8555`. Docker binds host 8555 tcp+udp (docker-proxy/DNAT, like P1). |
| PW3 | Container C1 | `cd /opt/nvr-platform && sudo docker compose up -d nvr-viewer` | The app restarts (about 10 s; CP Plus re-registers, as on every app deploy). Log line: "Low-delay live video (WebRTC) on :8555, candidates: 3.110.37.141:8555." |
| PW4 | AWS security group (X1, the user's) | Inbound **UDP 8555** and **TCP 8555**, source 0.0.0.0/0 (or only the viewers' office IPs). Nothing else. | Browsers can reach the media port. Without it, low delay fails after ~10–30 s per tile and MSE simply keeps playing ("standard delay: could not get through"). |
| PW5 | Each browser | Settings › This browser › **Low-delay live video** on. Per browser, off by default. | Tiles say "Live · low delay" or "Live · standard delay" (hover for the reason). |

**Checks after PW1–PW4 (read only):** `sudo ss -lunpt | grep 8555` shows docker-proxy on 8555 tcp and udp; inside the network `/nvr/api/status` has `"lowLatency":true`; in Chrome/Edge/Brave turn the switch on and open Live: tiles say "Live · low delay"; `chrome://webrtc-internals` shows the selected candidate pair with remote `3.110.37.141:8555` (udp). `sudo docker stats nvr-viewer` before and after: no new ffmpeg (WebRTC never starts a conversion).

**TCP through 443:** not possible with this stack. go2rtc's TCP fallback is ICE-TCP on its own port (8555/tcp, in PW2), and Caddy owns TCP 443 for HTTPS. Putting WebRTC on 443 would need either Caddy rebuilt with the layer4 plugin (to split TLS from ICE-TCP on one port) or a TURN server (coturn) on TLS 443, which needs a second IP or that same split. Not recommended now: on networks that block 8555 the tile keeps MSE over HTTPS 443 automatically. Optional and **not tried**: since HTTP/3 is off, UDP 443 is free; `- "443:8555/udp"` plus candidate `${PUBLIC_ADDRESS}:443` would let networks that only allow UDP 443 (QUIC) use WebRTC. It would conflict with HTTP/3 if that is ever turned on.

**New public IP:** nothing extra; the candidate follows `PUBLIC_ADDRESS` (section 5), then `docker compose up -d`.

**Rollback:** remove the 3 environment lines and 2 port lines (or restore `compose.yaml.bak-<UTC>`), `sudo docker compose up -d nvr-viewer`, delete the two security-group rules. Browsers that had the switch on go back to MSE by themselves.

**Load (estimate, not measured under load):** go2rtc packetises the same video it already receives (no conversion); per viewer it should cost about the same as MSE, a few % of a core at most (MSE measured on the PC: 45 sub-stream viewers ≈ 6 % of one core for go2rtc, see `load-test-plan-vm.md`). The recorder's upload does not change (one stream per camera, shared by all viewers).

## 13. Pending deploy (not applied): container hardening, Node 24, browser security headers

**NOT APPLIED. Nothing below has been done on the VM.** Prepared and tested on the dev PC on 2026-12-22 (commits `b92cbf0` Caddy headers, `deab567` Dockerfile, `e579673` compose; security review MEDIUM-4, MEDIUM-5, MEDIUM-6, LOW-5, LOW-7). Tested locally with the same Caddyfile and compose (test image, test names and ports, no gateway): the app runs as uid 10001 on Node 24 with a read-only root and no capabilities; Caddy sends the headers; live video, the low-delay page, a live clip (saved to `/data/clips`, downloaded through Caddy, valid MP4) and an ffmpeg watermark with the DejaVu font all worked with no CSP errors in Chromium; WebKit loaded every page with no CSP errors. **Not tested locally:** CP Plus Auto Connect with a real recorder (only a TCP connect to 7000), ISUP, recordings playback, MP4 export from recordings and evidence packs (the mock recorder has no recordings), Firefox.

| # | What | Change | Effect |
|---|------|--------|--------|
| PH1 | Image I1 `nvr-viewer` | Rebuilt as in section 4 from a commit that has `deab567`: `node:24-bookworm-slim`, user `app` uid/gid **10001**, `USER app`. | The app, go2rtc and ffmpeg run as uid 10001 instead of root. Node 20 → 24. |
| PH2 | Volume V1 `nvr-viewer-data` | One-time `chown -R 10001:10001` of everything in it. Modes stay as they are (600 files, 700 folders): fine, since the owner changes. | **Required:** without it the new image cannot read `nvrs.json` and restart-loops (`EACCES … /data/nvrs.json`, seen in the local test). |
| PH3 | `/opt/nvr-platform/compose.yaml` | Edited in place (see step 4; **do not copy the repo file over it**: the VM's file has `NVR_APP_CPPLUS_PLAYBACK` and `NVR_APP_CPPLUS_WRITES`, and maybe the WebRTC lines of section 12, which the repo file does not). nvr-viewer gets `cap_drop: [ALL]`, `read_only: true`, `tmpfs: ["/tmp:size=64m,mode=1777"]`; every published port gets `0.0.0.0:` in front. | Host ports listen on IPv4 only (no more `[::]`). The app writes only to `/data` (recorders, views, tours, alerts, bookmarks, settings backups, go2rtc.yaml, clips, evidence, previews), never `/tmp`, so 64 MB of tmpfs is plenty. |
| PH4 | `/opt/nvr-platform/Caddyfile` | Replaced by `deploy/nvr-platform/Caddyfile` (only change: the `header { … }` block inside `handle /nvr/*`). | Every `/nvr/` response gets Content-Security-Policy, `X-Frame-Options SAMEORIGIN`, `X-Content-Type-Options nosniff`, `Referrer-Policy no-referrer`. HSTS stays commented out until a domain with a Let's Encrypt certificate exists. |
| PH5 | Containers C1–C3 | `docker compose up -d` recreates nvr-viewer (image + settings), isup-gateway and Caddy (port bindings changed). | Both recorders drop and re-register (CP Plus ~10 s, Hikvision ~10–60 s). |

**Steps (on the VM, in this order):**

```bash
# 0. Backup first (as on 2026-12-22 04:04): data volume without clips, plus /opt/nvr-platform.
ts=$(date -u +%Y%m%dT%H%M%SZ); B=/root/nvr-backup-$ts; sudo install -d -m 700 "$B"
sudo tar czf "$B/nvr-viewer-data.tgz" -C /var/lib/docker/volumes/nvr-viewer-data/_data --exclude=./clips .
sudo tar czf "$B/opt.tgz" -C /opt nvr-platform
cd /opt/nvr-platform && sudo cp -p compose.yaml compose.yaml.bak-$ts && sudo cp -p Caddyfile Caddyfile.bak-$ts

# 1. Build the new image as in section 4 (upload the build context, docker build with a dated tag
#    nvr-viewer:vm-<YYYYMMDD> and :latest). Do NOT run "docker compose up" yet. Keep the current
#    image tag (today nvr-viewer:vm-20261222) for rollback.
sudo docker run --rm --entrypoint id nvr-viewer:latest        # expect uid=10001(app) gid=10001(app)

# 2. Stop the app, then give the data volume to uid 10001 (uses the new image, nothing to pull).
sudo docker compose stop nvr-viewer
sudo docker run --rm --user 0 --network none --entrypoint chown -v nvr-viewer-data:/data nvr-viewer:latest -R 10001:10001 /data
sudo ls -lnR /var/lib/docker/volumes/nvr-viewer-data/_data | awk '$3!="10001" && NF>8'   # expect no output

# 3. Caddyfile: upload deploy/nvr-platform/Caddyfile as /opt/nvr-platform/Caddyfile.new, then
sudo diff Caddyfile Caddyfile.new        # expect only the added header block
sudo mv Caddyfile.new Caddyfile && sudo chown root:root Caddyfile && sudo chmod 644 Caddyfile
```

```yaml
# 4. compose.yaml: edit by hand (sudo nano /opt/nvr-platform/compose.yaml); keep every other line.
#    nvr-viewer: replace its "security_opt" line with these four lines
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    read_only: true
    tmpfs: ["/tmp:size=64m,mode=1777"]
#    and put 0.0.0.0: in front of every published port, e.g.
      - "0.0.0.0:7000:7000/tcp"          # nvr-viewer
      - "0.0.0.0:7660:7660/tcp"          # isup-gateway: 7660/tcp, 7660/udp, 7661/tcp, 7662/tcp
      - "0.0.0.0:80:80/tcp"              # caddy: 80 and 443
#    (if section 12 was applied first: "0.0.0.0:8555:8555/tcp" and "0.0.0.0:8555:8555/udp";
#     if section 11 events/talk are on: "0.0.0.0:7663:7663/tcp" etc.)
```

```bash
# 5. Check and apply.
sudo docker compose config -q && echo OK
sudo docker compose up -d && sudo docker compose ps        # all Up, nvr-viewer and isup-gateway (healthy)
```

**Checks after step 5 (read only):**

- Container: `sudo docker exec nvr-viewer id` → `uid=10001(app)`; `sudo docker exec nvr-viewer node --version` → `v24.…`; `sudo docker inspect nvr-viewer --format '{{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.Config.User}}'` → `true [ALL] app`; `sudo docker top nvr-viewer` → node, go2rtc (and any ffmpeg) under uid 10001, none as root.
- Ports: `sudo ss -ltnup | grep -E ':(80|443|7000|766[0-2]) '` → only `0.0.0.0:…`, no `[::]:…`.
- Logs: `sudo docker compose logs --since 5m nvr-viewer | grep -iE 'running|auto connect|go2rtc|EACCES|EROFS'` → "NVR Viewer running", "Auto Connect listener on 0.0.0.0:7000", go2rtc running; no EACCES/EROFS.
- Headers, with your own login (curl asks for the password; never put it on the command line or in a document): `curl -sk -u nvradmin -o /dev/null -D - https://3.110.37.141/nvr/` → `Content-Security-Policy: default-src 'self'; script-src 'self' 'sha256-…' …`, `X-Frame-Options: SAMEORIGIN`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`.
- Recorders: CP Plus NVR001 comes back online over Auto Connect on 7000 and the Hikvision over ISUP (Home page shows both online; allow up to a minute).
- Browser (Chrome/Edge/Brave, DevTools console open): Home, Live (both recorders, live video plays), Recordings (play a CP Plus and a Hikvision recording), Settings, a recorder's Health and settings (its settings backups are listed). **No** "Content-Security-Policy" errors, except two expected lines from the player frame about `https://go2rtc.org/icons/…` (go2rtc's own icon links, blocked on purpose).
- One short export (Save as MP4, 1 min) downloads and plays; then delete it in the app. `sudo ls /var/lib/docker/volumes/nvr-viewer-data/_data/clips` → empty afterwards. Optionally an evidence pack with watermark from it (needs the DejaVu font, present in the image), then delete it.

**Rollback:**

```bash
cd /opt/nvr-platform
sudo docker tag nvr-viewer:vm-20261222 nvr-viewer:latest        # the image that ran before (root, Node 20)
sudo cp -p compose.yaml.bak-<ts> compose.yaml && sudo cp -p Caddyfile.bak-<ts> Caddyfile
sudo docker compose up -d && sudo docker compose ps
```

No chown back is needed: the old image runs as root and reads uid-10001 files. Files it writes while rolled back are root-owned again, so repeat step 2 before the next hardened deploy. Caddy headers only (if a page breaks): restore `Caddyfile.bak-<ts>` and `sudo docker compose restart caddy`. If needed, restore the data tgz from step 0 into the volume. Once accepted: `sudo rm -rf /root/nvr-backup-<ts>`, remove the `.bak-<ts>` files, and remove the old image tag (section 4).

**Keeping the CSP in step with the app:** the policy allows two inline scripts by hash: index.html's theme script and go2rtc v1.11.0's `stream.html` script. Editing the theme script, or upgrading go2rtc, needs a new hash in the Caddyfile (how: comment above the `header` block). The symptom of a stale hash: the theme flashes before paint (theme script), or live tiles and the Recordings player stay black with a "Executing inline script violates … script-src" console error (go2rtc).

## 14. Pending deploy (not applied): app security fixes (certificate approval, address checks, port 7000 budgets)

**NOT APPLIED.** App-only changes (security review HIGH-1, MEDIUM-2, MEDIUM-8, LOW-1), commits `4257151`, `1c2bbda`, `34e2c7d`, `9012cb0`. They ship with the next nvr-viewer image build (section 4, or PH1 of section 13 if both go together). No compose, Caddyfile, env or volume change is needed.

What changes on the VM once the new image runs:

| # | What | Effect on today's recorders |
|---|------|-----------------------------|
| PA1 | CP Plus Auto Connect only signs in to a recorder whose certificate an admin approved (no trust on first use). | **NVR001 keeps working with no action**: its record already has an approved certificate (`tlsPin` set; checked read-only on 2026-12-22, values not printed). J13218363 (saved as brand "auto", Hikvision over ISUP) is not affected: no CP Plus dials with that ID, and its page shows no certificate block. A *new* CP Plus recorder, or NVR001 after "Forget certificate", waits under **Certificate** on its page until someone presses **Approve**. |
| PA2 | Recorder addresses: loopback, link-local/metadata (169.254.169.254), 0.0.0.0, odd IPv4 spellings and the container names are refused on add, edit and Test connection. In the container the app listens on 0.0.0.0, so loopback is refused there too (`NVR_APP_ALLOW_LOCAL_RECORDERS` unset). | None: both saved recorders have no address (they dial in). |
| PA3 | Editing a recorder: a changed address, port or Recorder ID needs the password typed again. | None until someone edits one. |
| PA4 | Port 7000: dials from addresses no recorder signed in from share 64 handshakes; an address a recorder signed in from (last 7 days) has its own 32; dial-to-login deadline 15 s (was 45 s). | None for NVR001 (its address becomes "known" at its first sign-in after the restart). |

**Steps:** build and roll out the image as in section 4 (or with section 13). Then, read-only:

```bash
sudo docker compose logs --since 5m nvr-viewer | grep -iE 'auto connect|waiting for its certificate'
#   expect: 'Auto Connect: "NVR001" from <ip>:<port> registered and logged in.'
#   NOT expected: 'NVR001 ... is waiting for its certificate to be approved' (would mean its pin is missing)
```

- In the app: NVR001 online with cameras; its drawer shows **Certificate · Status Approved**. J13218363 online as before, no certificate block.
- If NVR001 unexpectedly shows **Waiting for your approval**: check that the **From** address is the shop's internet address (the same one the logs showed for NVR001 before the deploy) and press **Approve**; it signs in on its next dial.

**Rollback:** re-tag the previous image (section 4) and `docker compose up -d`. Records written by the new image stay readable by the old one (it ignores `tlsWaiting`; an approval writes `tlsPin` exactly as the old first-use pinning did).

### 2026-12-22 08:43–08:50 UTC: hardened app deploy, sections 13 and 14 applied (user approved)
- Backup: `/root/nvr-backup-20261222T084345Z/` (data volume without clips, `/opt/nvr-platform`), plus `compose.yaml.bak-20261222T084345Z` and `Caddyfile.bak-20261222T084345Z` in `/opt/nvr-platform`.
- Image `nvr-viewer:vm-20261222b` (= `:latest`) built on the VM from `git archive 07aca51:nvr-viewer`; runs as uid 10001 (`app`), Node v24.24.0. Previous images kept: `vm-20261222` (root, Node 20, from 085e91c) and `vm-20261221`.
- Data volume chowned to 10001:10001 (one-time, PH2). compose.yaml edited in place (PH3): nvr-viewer `cap_drop: [ALL]`, `read_only: true`, `tmpfs /tmp 64m`; every published port `0.0.0.0:`. CP Plus playback and writes lines kept. Caddyfile replaced (PH4, diff = header block only; theme-script hash checked against 07aca51's index.html).
- `docker compose up -d` at 08:45:21–08:45:31 UTC. NVR001 signed in at 08:45:32 (certificate approved, nothing waiting); Hikvision J13218363 online straight away.
- Checked: app uid 10001, go2rtc uid 10001, read-only root, CapDrop ALL; host ports IPv4 only (80, 443, 7000, 7660 tcp/udp, 7661, 7662); `/nvr/` 401 without login, `/lab-findings/stats` 404; Caddy's adapted config has CSP, X-Frame-Options, nosniff, Referrer-Policy (they apply to signed-in responses, not the 401); no Caddy errors; no EACCES/EROFS.
- Build folder and build cache (485 MB) removed. Disk 23 GB free.
- Rollback: section 13 "Rollback" with `<ts>` = 20261222T084345Z and image `nvr-viewer:vm-20261222`.
- Gateway not changed (image `isup-gateway:vm-20261221`); its container was recreated by `up -d` only because its port bindings changed.

### 2026-12-22 08:47–09:14 UTC: post-deploy checks on the real recorders (check agent)
- **No configuration, compose, container, image or code change on the VM.** Access: SSH port-forward to nvr-viewer:8787 (172.18.0.3); remote commands read-only (`docker inspect/ps/logs/stats`, `df`, `ls`/`find` of the data volume, `docker exec nvr-viewer ffprobe|ffmpeg … -f image2pipe -` to read frames of our own exports to stdout, `docker exec nvr-viewer node -e fetch(go2rtc)` which go2rtc refused with 401). A comparison script was piped to `sudo python3 -` over SSH; one copy briefly placed in `/tmp/cmpsnap-check.py` was removed at once.
- **Recorder writes (approved):** CP Plus NVR001 camera 2 brightness 50→52, Undo (→50), 50→52 again, restore of the backup taken just before (→50). Whole-settings backup before (`mxygpuc0-053b8b34`) and after (`mxygra9h-a5a85470`): 18 of 18 parts identical. The app added 4 backups to `settings-backups/8bf6a946/snapshots/` (incl. the restore's safety backup `mxygqz7z-d51cd1ec`) and 4 change records to its `changes.json`; they stay as the app's history (the app keeps the newest 20/50).
- **App data, created and deleted through the app:** 1 CP Plus export, 1 Hikvision export, 1 evidence pack, 1 tour (`zz-temp-check-tour`), 1 bookmark. Afterwards `clips/` is empty and `evidence/` holds only the empty folder `evidence/export-notes/` (made by the app; removal goes with V1). tours and bookmarks lists are empty.
- Disk 23 GB free (unchanged). Downloads only on the dev PC in `nvr-lab-testset/deploy-check/`.

### 2026-12-22 09:16–09:20 UTC: gateway update, section 11 PD1–PD3 applied (user approved)
- PD1: image `isup-gateway:vm-20261222` (= `:latest`) built on the VM from `isup-gateway/` at commit b775da3 (Dockerfile, .dockerignore, sdk, src, third_party uploaded to `/opt/nvr-platform/build/isup-gateway`, then removed with the build cache). Previous image `isup-gateway:vm-20261221` kept for rollback.
- PD2: compose.yaml backed up as `compose.yaml.bak-20261222T091742Z`; 4 environment lines added to isup-gateway (`ISUP_ALARM_ENABLE` 0, `ISUP_ALARM_MODE` mqtt, `ISUP_TALK_ENABLE` 0, `ISUP_TALK_DEVICES` empty, all from `.env` defaults). **Ports 7663/7664 not published.** `.env` unchanged.
- PD3: `docker compose up -d isup-gateway` at 09:17:42; healthy at 09:17:50; J13218363 online from 103.15.67.130 straight away.
- Checked: gateway `/health` = `{"ok":true,"playback":true,"events":false,"talk":false}`; app `/api/alerts` events false, talk false; no listener on 7663/7664; a Hikvision snapshot through the new gateway (200, 5.7 s, deleted); nvr-viewer and Caddy untouched. Disk 22 GB free.
- Rollback: `sudo docker tag isup-gateway:vm-20261221 isup-gateway:latest && sudo cp -p compose.yaml.bak-20261222T091742Z compose.yaml && sudo docker compose up -d isup-gateway`.
- PD4–PD6 (turning events or talk on, security-group rules, recorder writes) not done; each needs its own approval.

### 2026-12-22 09:45–09:50 UTC: app fixes deploy (user approved)
- Backup `/root/nvr-backup-20261222T094503Z/`. Image `nvr-viewer:vm-20261222c` (= `:latest`) from `git archive 3d5e63f:nvr-viewer` (tests 1432/1432 on a clean copy): tile toolbar "More" menu (e935f85), AI lab server-controlled and off (d093ca0, `NVR_APP_LAB` unset), export progress fix (b3185ae), CP Plus fast-playback fallback and real certificate range (3d5e63f), settings wording (7304975). CSP theme hash unchanged.
- `docker compose up -d nvr-viewer` at 09:45:50; healthy; NVR001 signed in at 09:46:01. `/api/status` shows `lab.enabled false`; `/nvr/lab-findings/stats` 404; page has no "AI Lab". No compose, Caddy, gateway or volume change. Build folder and cache removed.
- Rollback: `sudo docker tag nvr-viewer:vm-20261222b nvr-viewer:latest && sudo docker compose up -d nvr-viewer`.

## 15. PROPOSED, not applied: the user-management rollout, M1–M6 (spec §15.2 steps 1–8)

**PROPOSED, NOT APPLIED. Nothing below has been done on the VM; every stage needs the user's approval first.** Written on the dev PC on 2026-12-22 (T1.14, extended for the whole build). It takes the VM from today (section 8 onwards: `nvr-viewer:vm-20261222c`, JSON files, Caddy Basic Auth, no sign-in in the app) to the end state (Postgres, sign-in with TOTP for everyone, orgs, roles, plans, platform staff, sharing; Basic Auth gone) in stages S0–S6. Each stage has a backup first, exact commands, checks on the real recorders, a rollback and, where the spec asks, a soak. **"Check at deploy time"** marks wiring the integration lane is still finishing: confirm it against the commit being deployed before running that line.

Files: `deploy/nvr-platform/compose.postgres.yaml` (Postgres, backups, migrations; the app untouched), `compose.proxy-secret.yaml` (the proxy secret), `compose.postgres-app.yaml` (the switch: the app's database wiring), `compose.auth.yaml` (sign-in required), `deploy/postgres/` (`init.sql`, `pg_hba.conf`, `backup.sh`, `restore-drill.sh`, `selftest.sh`) and `nvr-viewer/scripts/restore-drill.js`. Every overlay is switched on by the one `COMPOSE_FILE=` line in `/opt/nvr-platform/.env`, so `sudo docker compose …` works as before; `compose.yaml` itself is not edited.

**Tested on the PC** (`bash deploy/postgres/selftest.sh`, Docker, throwaway secrets, everything removed afterwards): the compose files merge and validate in both stages: with `compose.postgres.yaml` alone nvr-viewer is exactly as before (no database settings, no dependency on Postgres); with `compose.proxy-secret.yaml`, `compose.postgres-app.yaml` and `compose.auth.yaml` added it gets `NVR_APP_AUTH=required`, `NVR_APP_PUBLIC_URL=https://<address>/nvr` and the public healthcheck, keeps its `isup-gateway` dependency and gets `postgres` (healthy), the three database secrets, the proxy secret and `NVR_APP_STORAGE=postgres`; Postgres starts from an empty volume as uid 70 with **no capabilities** and a read-only root; `init.sql` makes the roles (nvr_app NOINHERIT; only nvr_system and nvr_backup bypass RLS; nobody is superuser); the superuser is refused over TCP; `nvr-migrate` applies every migration as nvr_owner, and a second run applies nothing; fixture rows; `backup.sh once` makes a 0600 dump in 0700 folders; the restore drill restores it into a throwaway server, passes the app's schema check and matches the live counts; a row added after the dump is reported (and fails `--strict`); a truncated dump fails the drill. Caddy's `{file.*}` placeholder was tested with the VM's exact image (`caddy:2-alpine`, v2.11.9, `sha256:003a9780…836f0`): it sends the file's content without the trailing newline and replaces a forged client header. File permissions were tested in containers: root without capabilities (Caddy) reads a `10001:0 0440` file but not a `10001` `0400` one, uid 70 reads its `70:70 0400` files.
**Not tested:** anything on the VM; the real recorders; a full Postgres-mode app with sign-in on the PC is the integration lane's check (S0).

### 15.1 What is new on the VM (inventory rows once applied)

| # | Type | Name / path | Notes |
|---|------|-------------|-------|
| C4 | Container | `nvr-postgres` | `postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5` (PostgreSQL 18.7). **No published port**; network `nvr-platform` only (alias `postgres`). uid 70, `cap_drop: [ALL]` with no additions, no-new-privileges, read-only root, tmpfs `/var/run/postgresql` and `/tmp`, mem 512 MB, shm 128 MB, pids 256, healthcheck `pg_isready`. shared_buffers 128 MB, max_connections 40. |
| C5 | Container | `nvr-postgres-backup` | Same image, uid 70, runs `backup.sh loop`: `pg_dump -Fc` as `nvr_backup` daily at 02:30 UTC; keeps 7 daily + 4 weekly (Sunday's). mem 128 MB, same hardening. Healthy while a dump succeeded within 26 h. |
| C6 | One-off | `nvr-migrate` (profile `tools`) | `sudo docker compose run --rm nvr-migrate`: `node scripts/migrate.js` in the nvr-viewer image, the only container given the owner's URL. Never started by `up`. |
| V4 | Volume | `nvr-postgres-data` → /var/lib/postgresql | The database. **Secret content** (password hashes, TOTP secrets and recorder secrets, the last two encrypted with the org keys under the master key). |
| V5 | Volume | `nvr-backups` | `daily/`, `weekly/` dumps (0600, folders 0700, owner 70) and `last-ok`. |
| V1+ | In volume `nvr-viewer-data` | `MIGRATED_TO_PG` (marker, S2), `mail-outbox.log` (0600, from S3) | The dev mailer's file holds sign-in, reset and invitation links: secret. |
| I4 | Image | postgres:18-alpine (digest above) | Pulled from Docker Hub. |
| D4 | Files | `/opt/nvr-platform/compose.{postgres,proxy-secret,postgres-app,auth}.yaml` (root 644); `/opt/nvr-platform/postgres/` (root 755): `init.sql`, `pg_hba.conf`, `backup.sh` (644), `restore-drill.sh` (755) | |
| D5 | Secrets | `/opt/nvr-platform/secrets/` (stays root 700); files in 15.2 | |
| E1 | `.env` line | `COMPOSE_FILE=compose.yaml:compose.postgres.yaml:compose.proxy-secret.yaml` (S1), `…:compose.postgres-app.yaml` (S2), `…:compose.auth.yaml` (S3) | Take a file out of the line and `up -d` to undo a stage. |
| X2 | Caddyfile | `header_up X-Nvr-Proxy-Secret …` (S1); `basic_auth` block removed (S5) | Backups `Caddyfile.bak-<ts>`. |

### 15.2 Secrets, environment and jobs

**Secret files** in `/opt/nvr-platform/secrets/`. Each holds one value with no trailing newline. Compose secrets on one host are bind mounts, so the container sees the host file's owner and mode; no container keeps `DAC_OVERRIDE` to read past them (checked in containers on the PC).

| File | Owner | Mode | Read by | Holds | From |
|---|---|---|---|---|---|
| `pg_superuser` | 70:70 | 0400 | nvr-postgres (initdb) | the `postgres` password (usable only on the container's own socket) | S1 |
| `pg_owner`, `pg_app`, `pg_system`, `pg_backup` | 70:70 | 0400 | nvr-postgres (`init.sql`, first start only); `pg_backup` also nvr-postgres-backup | 64 hex characters each | S1 |
| `db_migrate_url` | 10001:10001 | 0400 | nvr-migrate only (`NVR_APP_DB_MIGRATE_URL_FILE`) | `postgres://nvr_owner:<pg_owner>@postgres:5432/nvr` | S1 |
| `proxy_secret` | 10001:0 | 0440 | nvr-viewer and Caddy (root without capabilities reads it through group 0) | 64 hex characters | S1 |
| `db_app_url` | 10001:10001 | 0400 | nvr-viewer (`NVR_APP_DB_URL_FILE`) | `postgres://nvr_app:<pg_app>@postgres:5432/nvr` | made S1, used S2 |
| `db_system_url` | 10001:10001 | 0400 | nvr-viewer (`NVR_APP_DB_SYSTEM_URL_FILE`) | `postgres://nvr_system:<pg_system>@postgres:5432/nvr` | made S1, used S2 |
| `nvr_master_key` | 10001:10001 | 0400 | nvr-viewer (`NVR_APP_MASTER_KEY_FILE`; the app refuses any group/other bit) | 32 random bytes, base64. **Backed up separately from the dumps.** | made S1, used S2 |
| `basicauth.caddy` (exists) | root | 0600 | Caddy | Basic Auth user and hash | kept after S5 (compose.yaml still mounts it); remove with the mount line in a later clean-up |

**New app environment** (all set by the overlays; nothing goes into `secrets/isup.env`):

| Variable | Value on the VM | Stage | Notes |
|---|---|---|---|
| `NVR_APP_TRUST_PROXY` | `1` | S1 | With `NVR_APP_PROXY_SECRET_FILE=/run/secrets/proxy_secret`. **Required from the first new image:** since `a1c6463` the app refuses to start on 0.0.0.0 with sign-in off unless proxy trust is on (or `NVR_APP_ALLOW_OPEN_NO_AUTH=1`, which this plan does not use). |
| `NVR_APP_STORAGE` | `postgres` | S2 | Plus `NVR_APP_DB_URL_FILE`, `NVR_APP_DB_SYSTEM_URL_FILE`, `NVR_APP_MASTER_KEY_FILE`. `NVR_APP_DB_POOL` stays unset (10 per pool). `NVR_APP_LEGACY_ORG` stays unset (`moreyeahs`). |
| `NVR_APP_AUTH` | `required` | S3 | Needs Postgres, the platform org (bootstrap) and proxy trust, or the app refuses to start. |
| `NVR_APP_PUBLIC_URL` | `https://${DOMAIN:-${PUBLIC_ADDRESS}}/nvr` = `https://3.110.37.141/nvr` today | S3 | The app is served under `/nvr` (`NVR_APP_BASE_PATH=/nvr`, Caddy `handle /nvr/*`). Links become `https://3.110.37.141/nvr/#/setup?token=…`. |
| `NVR_APP_MAIL`, `NVR_APP_MAIL_DEV_FILE` | `dev`, `/data/mail-outbox.log` | S3 | No email provider: messages are appended to that file (0600) in the data volume. |
| `NVR_APP_COOKIE_PREFIX` | unset (`host`) | – | Cookies `__Host-nvr_sid` / `__Host-nvr_mfa`: Secure, Path=/, host-only. `__Host-` works on the bare IP over HTTPS and the app under `/nvr` still receives them (Path=/; checked in Chromium, `src/identity/cookies.js`). Fallback only if a browser refuses them: `NVR_APP_COOKIE_PREFIX=none` (plain names, still Secure and HttpOnly; Path stays `/`). |
| `NVR_APP_PASSKEY_REQUIRED_STEPUP`, `NVR_APP_WEBAUTHN_RP_ID`, `NVR_APP_WEBAUTHN_ORIGIN` | unset | – | Passkeys stay off (no domain); TOTP stands in for the passkey step-up (kill switches, staff changes, break-glass). |
| `NVR_APP_OIDC_*` | unset | – | Google / Microsoft sign-in off (also off without a domain). |
| `NVR_APP_LAB` | unset | – | AI lab off; `ai.lab` / `lab.use` follow it. |
| `NVR_APP_ALLOW_OPEN_NO_AUTH` | **never set on the VM** | – | |
| Image `UV_THREADPOOL_SIZE` | `12` (Dockerfile) | S1 | Password hashing uses at most half of it. |

**Background jobs** (inside the app, Postgres mode, no cron of ours): support-session expiry (1 min), approval expiry (5 min), org purge (hourly), sign-in throttle prune (daily) and challenge prune (hourly) with sign-in on, the email outbox worker once the platform org exists; plus the `nvr-postgres-backup` container (02:30 UTC). Check at deploy time: `sudo docker compose logs nvr-viewer | grep 'job .* failed'` shows nothing.

**Memory:** limits nvr-viewer 2 GB, isup-gateway 3 GB, Caddy 256 MB, Postgres 512 MB, backup 128 MB (5.9 GB of 8 GB as limits; about 1.3 GB in use expected).

### 15.3 Images kept for rollback, and how each new image is built

- **Keep until the end state is accepted:** `nvr-viewer:vm-20261222c` (today's app, JSON, no sign-in) and `isup-gateway:vm-20261222` (the gateway is not changed by this rollout). Older app tags (`vm-20261222b`, `vm-20261222`, `vm-20261221`) can go before S1 to free disk: `sudo docker rmi nvr-viewer:vm-20261222b nvr-viewer:vm-20261222 nvr-viewer:vm-20261221`.
- **One new image, `nvr-viewer:vm-<YYYYMMDD>`, carries all of M1–M6** (built together). Further fixes during the rollout get `…b`, `…c` tags as before; keep the previous new tag each time.

**S0, on the PC, before any build (all must pass on the exact commit `<C>` to deploy):**

```bash
cd nvr-viewer
npm test                        # includes the leak suite (test/tenancy-leak-*.test.js) and every contract suite
npm run test:pg                 # the same integration and leak tests against a throwaway postgres:18-alpine
cd .. && bash deploy/postgres/selftest.sh       # init.sql, migrations, backup, restore drill, the overlays' merge
# The CSP hash of index.html's theme script must still match the Caddyfile (section 13; the org pages
# must not add inline scripts): compare the printed hash with the sha256-… in deploy/nvr-platform/Caddyfile
node -e "const h=require('fs').readFileSync('nvr-viewer/public/index.html','utf8').match(/<script>([\s\S]*?)<\/script>/)[1];console.log(require('crypto').createHash('sha256').update(h).digest('base64'))"
git status --short nvr-viewer   # nothing uncommitted that matters; the image is built from <C> only
```

Plus the integration lane's end-to-end check on the PC (Postgres mode, sign-in on, a mock recorder): sign-in with TOTP, the platform console, an org with a member, a share and a guest link, with the browser console free of CSP errors (check at deploy time that it was run on `<C>`).

**Build on the VM** (section 4's way; the build context is the committed tree only):

```bash
# PC: upload the committed app tree and the deploy files of commit <C>
ssh -i ~/.ssh/poc.pem ubuntu@3.110.37.141 'sudo install -d -m 700 /opt/nvr-platform/build/nvr-viewer /opt/nvr-platform/build/deploy'
git archive <C>:nvr-viewer | ssh -i ~/.ssh/poc.pem ubuntu@3.110.37.141 'sudo tar xf - -C /opt/nvr-platform/build/nvr-viewer'
git archive <C> deploy/nvr-platform deploy/postgres | ssh -i ~/.ssh/poc.pem ubuntu@3.110.37.141 'sudo tar xf - -C /opt/nvr-platform/build/deploy'
# VM: build with a dated tag; do NOT "up" yet (the stage says when)
T=vm-<YYYYMMDD>
sudo docker build -t nvr-viewer:$T -t nvr-viewer:latest /opt/nvr-platform/build/nvr-viewer
sudo docker run --rm --entrypoint sh nvr-viewer:$T -c 'id; node --version; ls src/db/migrations | tail -n 1; ls scripts | grep -E "bootstrap|migrate|restore-drill"'
```

`:latest` is what compose runs; re-tagging `:latest` to `vm-20261222c` is part of the rollbacks below.

### 15.4 The stages

The order (spec §15.2): **S1** proxy secret + Postgres beside the app + the new image, still JSON → **S2** the switch to Postgres (M1 done) → **S3** sign-in required, Basic Auth still on (M2) → **S4** M3–M6 checks and the 3-day soak → **S5** Basic Auth removed → **S6** (later) the domain. Do not combine stages: each must be checked before the next.

**Backup first, every stage** (section 6, plus Postgres once it exists). Keep `$ts` for that stage's rollback:

```bash
ts=$(date -u +%Y%m%dT%H%M%SZ); B=/root/nvr-backup-$ts; sudo install -d -m 700 "$B"
sudo tar czf "$B/nvr-viewer-data.tgz" -C /var/lib/docker/volumes/nvr-viewer-data/_data --exclude=./clips .
sudo tar czf "$B/opt.tgz" -C /opt nvr-platform
cd /opt/nvr-platform && sudo cp -p .env .env.bak-$ts && sudo cp -p Caddyfile Caddyfile.bak-$ts
# from S1 on, also a fresh dump (lands in the nvr-backups volume):
sudo docker compose exec postgres-backup sh /opt/nvr-backup/backup.sh once 2>/dev/null || echo "no Postgres yet"
free -m; df -h /        # expect > 2 GB available and > 5 GB free disk
```

**Checks on the real recorders** (after S1, S2, S3, S5; as after section 13): CP Plus NVR001 back online over Auto Connect (`sudo docker compose logs --since 5m nvr-viewer | grep -i 'auto connect'`), Hikvision J13218363 online over ISUP; Live on both (video plays); Recordings: a CP Plus and a Hikvision recording plays; views and tours as before; a recorder's Health page and its settings backups listed; one 1-minute MP4 export downloads and plays, then deleted in the app. **No** recorder writes as part of the checks unless approved separately.

#### S1: proxy secret, Postgres beside the app, the new image (spec steps 1–3, 5; T2.3). App still JSON, sign-in off.

Prerequisite: S0 passed; image built (15.3). The proxy secret goes in **with** the first new image (the new image refuses to start without it).

```bash
# 1. Backup (above). Then the deploy files from the build folder:
cd /opt/nvr-platform
sudo install -d -m 755 postgres
sudo cp build/deploy/deploy/postgres/{init.sql,pg_hba.conf,backup.sh,restore-drill.sh} postgres/
sudo cp build/deploy/deploy/nvr-platform/compose.{postgres,proxy-secret,postgres-app,auth}.yaml .
sudo chown -R root:root postgres compose.*.yaml && sudo chmod 644 postgres/* compose.*.yaml && sudo chmod 755 postgres/restore-drill.sh
sudo docker pull postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5

# 2. Secrets: made on the VM, never printed (nothing below echoes a value).
cd /opt/nvr-platform/secrets
sudo sh -c 'umask 077; for f in pg_superuser pg_owner pg_app pg_system pg_backup proxy_secret; do openssl rand -hex 32 | tr -d "\n" > $f; done'
sudo sh -c 'umask 077; u() { printf "postgres://%s:%s@postgres:5432/nvr" "$1" "$(cat "$2")"; };
  u nvr_app pg_app > db_app_url; u nvr_system pg_system > db_system_url; u nvr_owner pg_owner > db_migrate_url;
  openssl rand -base64 32 | tr -d "\n" > nvr_master_key'
sudo chown 70:70 pg_superuser pg_owner pg_app pg_system pg_backup && sudo chmod 0400 pg_superuser pg_owner pg_app pg_system pg_backup
sudo chown 10001:10001 db_app_url db_system_url db_migrate_url nvr_master_key && sudo chmod 0400 db_app_url db_system_url db_migrate_url nvr_master_key
sudo chown 10001:0 proxy_secret && sudo chmod 0440 proxy_secret
sudo ls -ln; sudo wc -c pg_* db_* nvr_master_key proxy_secret    # owners/modes as in 15.2; 64, ~84–87, 44, 64 bytes
#    Master key, kept apart from the dumps: copy it now into a user-only folder on the PC, NOT next to the backups:
#    ssh -i ~/.ssh/poc.pem ubuntu@3.110.37.141 'sudo cat /opt/nvr-platform/secrets/nvr_master_key' > <user-only folder>/nvr_master_key
#    A lost master key = recorder passwords and TOTP secrets in the database cannot be decrypted.

# 3. Caddy sends the header first (today's image ignores it):
cd /opt/nvr-platform && sudo nano Caddyfile     # replace the line   reverse_proxy nvr-viewer:8787   with:
#		reverse_proxy nvr-viewer:8787 {
#			header_up X-Nvr-Proxy-Secret {file./run/secrets/proxy_secret}
#		}
#  ({file.*}: Caddy v2.11.9, tested with the VM's exact image; it replaces any header a client sends, and with no
#   trusted_proxies Caddy also replaces a client's X-Forwarded-For, so the app's "last hop" is the real client.)
sudo diff Caddyfile.bak-$ts Caddyfile          # only those lines

# 4. Postgres: overlays on (app overlays come in S2/S3), init.sql runs once on the empty volume.
echo 'COMPOSE_FILE=compose.yaml:compose.postgres.yaml:compose.proxy-secret.yaml' | sudo tee -a .env > /dev/null
sudo docker compose config -q && echo OK
sudo docker compose up -d postgres && sudo docker compose ps postgres          # (healthy) within a minute
sudo docker compose logs postgres | grep -E 'init process complete|ERROR|FATAL'   # only "init process complete"
sudo docker exec nvr-postgres psql -X -At -U postgres -d nvr -c "select rolname, rolsuper, rolbypassrls, rolinherit from pg_roles where rolname like 'nvr\_%' order by 1"
#   expect: nvr_app|f|f|f  nvr_backup|f|t|t  nvr_owner|f|f|t  nvr_system|f|t|t
#   If init failed (a missing secret): fix it, then  sudo docker compose rm -sf postgres && sudo docker volume rm nvr-postgres-data  and start again.
sudo docker compose run --rm nvr-migrate      # "migrate: N applied; schema at N"

# 5. The new app image with proxy trust (JSON mode, sign-in off), Caddy with the secret, the backup service:
sudo docker compose up -d && sudo docker compose ps     # all Up; nvr-viewer, postgres, postgres-backup (healthy)
sudo docker compose logs --since 5m nvr-viewer | grep -iE 'running|proxy trust|refus|error'   # "Proxy trust on", no refusal
sudo docker exec nvr-caddy wget -qO- http://nvr-viewer:8787/nvr/api/status     # straight to the app, no header: "403 Forbidden"
sudo docker compose exec postgres-backup sh /opt/nvr-backup/backup.sh once     # "ok: daily/nvr-<UTC>.dump"
sudo /opt/nvr-platform/postgres/restore-drill.sh                               # "restore drill: PASS"
sudo rm -rf /opt/nvr-platform/build && sudo docker builder prune -af
```

Checks: the real recorders (above); the site through Caddy with the Basic Auth login works as before; `/nvr/lab-findings/stats` 404.
Soak: until the first nightly dump (02:30 UTC) is in `daily/` and `nvr-postgres-backup` is healthy; then S2.
Rollback: `sudo cp -p .env.bak-$ts .env` (no `COMPOSE_FILE`), `sudo docker tag nvr-viewer:vm-20261222c nvr-viewer:latest`, `sudo docker compose up -d --remove-orphans` (today's app, Postgres containers removed, volumes kept); the Caddy header can stay (the old app ignores it) or `sudo cp -p Caddyfile.bak-$ts Caddyfile && sudo docker compose restart caddy`.

#### S2: the switch to Postgres, today's data into MoreYeahs (spec step 4; M1 done)

```bash
# 1. Backup (above, including the dump). Then stop the app: no writes during the migration.
cd /opt/nvr-platform && sudo docker compose stop nvr-viewer
# 2. The app's database wiring on (the app stays stopped):
sudo sed -i 's#^COMPOSE_FILE=.*#&:compose.postgres-app.yaml#' .env && grep ^COMPOSE_FILE .env && sudo docker compose config -q
sudo docker compose run --rm nvr-migrate                                    # "0 applied" (same image as S1)
# 3. JSON -> Postgres, run in a one-off container of the app service: the app's own environment, so legacy
#    flags that are on (NVR_APP_CPPLUS_VIDEO, _PLAYBACK, _WRITES, _SUBLINK_TLS …) become MoreYeahs overrides.
sudo docker compose run --rm --no-deps nvr-viewer npm run migrate:json -- --data /data --dry-run
#   expect: "Dry run: nothing was written", counts per kind = what the app shows today (recorders 2, views, tours, …),
#   "overrides from legacy settings (would write): …" listing the CP Plus flags that are on.
sudo docker compose run --rm --no-deps nvr-viewer npm run migrate:json -- --data /data
#   expect each kind "N in JSON, N added, 0 already there, 0 in another org, 0 left out", then
#   "Verified: identical. Marker written."  Exit code 1 = differences (names kind, id, field): stop and roll back.
#   Check at deploy time whether clips need "--clips /data/clips" (the default clips folder is /data/clips).
# 4. Start in Postgres mode:
sudo docker compose up -d nvr-viewer && sudo docker compose ps nvr-viewer   # (healthy)
sudo docker compose logs --since 5m nvr-viewer | grep -iE 'storage|schema|master key|nvr_app|warn|error'
#   expect the startup checks to pass (schema version, nvr_app not superuser/owner/BYPASSRLS, master key unwraps)
sudo docker exec nvr-postgres psql -X -At -U postgres -d nvr -c "select slug, kind, plan_key from app.orgs order by 1"   # moreyeahs …
```

Checks: the real recorders (above), with special care for what moved: both recorders' saved logins still work (decrypted from Postgres), the CP Plus certificate stays approved, views, tours, bookmarks, clips and evidence listed, settings history listed, live alerts settings as before; CP Plus playback and settings writes still allowed (they are now MoreYeahs overrides: check the flags are still on in `.env`/compose too).
Soak: at least 2 days with nightly dumps and one `restore-drill.sh` before S3; this is the last stage that can go back to JSON.
Rollback (only until S3): `sudo sed -i 's#:compose.postgres-app.yaml##' .env && sudo docker compose up -d nvr-viewer` (JSON again; it warns about the marker; anything written in Postgres mode since the switch is lost; spec §15.4). Worse cases: restore the dump (15.5).

#### S3: sign-in required, Basic Auth still on (spec step 6; M2)

The user does the bootstrap themselves, in their own SSH terminal: the setup link is printed only there and must not be pasted into a chat, a ticket or this document.

```bash
# 1. Backup (above, including the dump).
cd /opt/nvr-platform
# 2. First super admin, with sign-in still off (the app refuses sign-in until this platform org exists):
sudo docker compose exec -e NVR_APP_PUBLIC_URL=https://3.110.37.141/nvr nvr-viewer \
  node scripts/bootstrap.js --email <the user's email> --name "<the user's name>"
#   prints https://3.110.37.141/nvr/#/setup?token=…, valid 30 minutes. Do steps 3–4 within that time.
#   Check at deploy time: if the link runs out, whether bootstrap may be run again (it refuses once platform staff exists).
# 3. Sign-in on:
sudo sed -i 's#^COMPOSE_FILE=.*#&:compose.auth.yaml#' .env && grep ^COMPOSE_FILE .env && sudo docker compose config -q
sudo docker compose up -d nvr-viewer && sudo docker compose ps nvr-viewer   # (healthy): the healthcheck is now /api/auth/methods
sudo docker compose logs --since 5m nvr-viewer | grep -iE 'auth|refus|error'
# 4. In the browser: open the link (Basic Auth login first, as now), set the password, then TOTP is forced
#    before anything else: scan the code, confirm, store the recovery codes offline.
```

Then, signed in as the super admin:
- Check at deploy time: how the first super admin gets into MoreYeahs. `migrate:json` made MoreYeahs with no Owner (no super admin existed in S2). Expected path: the platform console → Orgs → MoreYeahs → invite its Owner (`src/platform/owner-invitation.js`); the invitation link is shown on the screen to copy.
- Invite the other people (invitation-only sign-up): each invitation's link is shown to the admin who made it, to hand over by hand. The dev mailer also writes every message to `/var/lib/docker/volumes/nvr-viewer-data/_data/mail-outbox.log` (0600; read with `sudo tail -n 40 …`, never copy it off the VM). The screens are the normal path; the file is the fallback.

Checks:
- `/nvr/` after Basic Auth shows the sign-in page; `curl -sk -u nvradmin -o /dev/null -w '%{http_code}\n' https://3.110.37.141/nvr/api/nvrs` → 401 (curl asks for the Basic Auth password; never put it on the command line).
- The cookie (DevTools → Application → Cookies): `__Host-nvr_sid`, Secure, HttpOnly, Path `/`, no Domain, SameSite as the app sets it. If a browser drops it (signs in, then is signed out at once): add `NVR_APP_COOKIE_PREFIX: none` to `compose.auth.yaml` and `up -d nvr-viewer`.
- Sign out, sign in again: password, then the TOTP code. A wrong code is refused; after repeated failures the throttle answers (no lock-out of the recorders, which dial in on 7000/7660 regardless).
- The real recorders (above), signed in as the super admin.
- Passkeys and Google/Microsoft sign-in are not offered (no domain).

Rollback: `sudo sed -i 's#:compose.auth.yaml##' .env && sudo docker compose up -d nvr-viewer` (sign-in off, still Postgres, still Basic Auth + proxy secret). From here on Postgres → JSON is no longer offered (users exist only in Postgres; spec §15.4).

#### S4: M3–M6 in use, and the 3-day soak (spec step 7)

M3 (enforcement everywhere, audit), M4 (plans, entitlements, limits), M5 (platform staff, support access) and M6 (sharing) are in the same image: they are on from S3. This stage checks them and soaks for **at least 3 days**, with the users signing in through both layers (Basic Auth, then the app).

Checks (in the app, no recorder writes unless approved):
- M3: a MoreYeahs member with a narrow role sees only what the role gives (e.g. live on one site, no settings); the org audit log lists sign-ins, invitations and role changes; a request for another org's recorder id gives "not found".
- M4: MoreYeahs' plan and the overrides `migrate:json` wrote for the legacy flags show in the platform console (Orgs → MoreYeahs → features); limits are per customer org; the platform org has `customers.manage` on and `support.approve` off; `ai.lab` stays off (`NVR_APP_LAB` unset).
- M5: the platform console (`/nvr/#/platform`, `/api/platform/*`) answers only platform staff: a MoreYeahs member gets 403/404 from `https://3.110.37.141/nvr/api/platform/orgs`; Enter / View-as for support needs the org's approval when the org asks for it, has a reason, shows the banner and is audited; billing and read-only auditor staff stay read-only inside an org; a kill switch asks for a fresh TOTP code (the passkey stand-in).
- M6: share one camera with another org (or a group) with a schedule: outside the schedule the holder is told why; a guest link is made (it opens only after S5, see there).
- Daily: `sudo docker compose ps` (all healthy), `sudo ls -ln /var/lib/docker/volumes/nvr-backups/_data/daily` (a new dump each night), `sudo docker compose logs --since 24h nvr-viewer | grep -ciE 'error|job .* failed'`, the platform audit for anything unexpected.
- On the PC, during the soak: the leak suite against a staging copy (spec step 7: from the PC, against a copy on the PC, **never** the real recorders or the VM): `npm test` and `npm run test:pg` on the deployed commit.

Rollback: as S3 (sign-in off), or the previous new image tag for a code fault (`sudo docker tag nvr-viewer:vm-<previous new> nvr-viewer:latest && sudo docker compose up -d nvr-viewer`; migrations are additive within a milestone, spec §15.4).

#### S5: Caddy Basic Auth removed (spec step 8; after the 3-day soak, with approval)

```bash
# 1. Backup (above). Keep the old Caddyfile:
cd /opt/nvr-platform && sudo cp -p Caddyfile Caddyfile.bak-$ts
# 2. Remove the basic_auth block (and its comment line "The app has no login of its own …") from handle /nvr/*:
sudo nano Caddyfile
#		basic_auth {
#			import /etc/caddy/secrets/basicauth.caddy
#		}
sudo diff Caddyfile.bak-$ts Caddyfile          # only those lines removed
sudo docker compose restart caddy && sudo docker compose logs --since 2m caddy | grep -iE 'error|warn'
```

Checks: `curl -sk -o /dev/null -w '%{http_code}\n' https://3.110.37.141/nvr/` → 200 (the sign-in page, no Basic Auth prompt); `…/nvr/api/nvrs` → 401; `…/nvr/api/platform/orgs` → 401; `…/lab-findings/stats` → 404; `…/` → 302 to `/nvr/`. Sign in with TOTP in a fresh private window. A guest link from S4 opens (`/nvr/s/<token>`; with its password if it has one). API keys (Authorization: Bearer, M7 code) now reach the app (with Basic Auth on, the Authorization header was Caddy's). The real recorders (above). The CSP headers still come with every `/nvr/` response.
Rollback: `sudo cp -p Caddyfile.bak-$ts Caddyfile && sudo docker compose restart caddy` (Basic Auth back; nothing else changes).
After acceptance: remove the `/root/nvr-backup-*` folders of S1–S5, the `.bak-*` files and the `nvr-viewer:vm-20261222c` tag; `secrets/basicauth.caddy` and its compose.yaml mount line can go in a later clean-up.

#### S6: later, once a domain exists (spec step 9; not part of this rollout)

`DOMAIN` and `TLS_EMAIL` in `.env` (section 5): `NVR_APP_PUBLIC_URL` follows automatically; set `NVR_APP_WEBAUTHN_RP_ID`, register passkeys for both super admins (break-glass prerequisite), then `NVR_APP_PASSKEY_REQUIRED_STEPUP=1`; HSTS in the Caddyfile; OIDC only if wanted (`NVR_APP_OIDC_*` client id and secret as secret files: check at that time); an email provider (`NVR_APP_MAIL`).

### 15.4a One-session test deploy (the user's choice, 2026-12-22): S1 + S2 + S3 together, Basic Auth kept

**PROPOSED, NOT APPLIED; needs the user's approval of these exact steps.** The user asked to put the whole build on the VM at once for testing, as one feature. The stages above run back to back in one sitting, with no soaks. **Caddy Basic Auth stays on** (it is the outer guard while testing; S5 stays a separate later step), and the app's own sign-in is on behind it.

1. **PC:** S0 checks on the exact commit `<C>`: `npm test`, `npm run test:pg`, `selftest.sh` and the CSP hash. Then build on the VM as in 15.3 (tag `vm-<YYYYMMDD>`; `vm-20261222c` is kept).
2. **VM:** backup (15.4 "Backup first"), then S1 steps 1–5: deploy files, secrets (never printed), the Caddy proxy-secret header, Postgres up, `nvr-migrate`, the app up in JSON mode, a backup and the restore drill. Quick check: both recorders online, Live plays.
3. **VM:** S2 steps 1–4: stop the app, add the `compose.postgres-app.yaml` line, run `migrate:json --dry-run`, then the real run (it must say "Verified: identical"). Start in Postgres mode. Check that the orgs list shows `moreyeahs`.
4. **The user, in their own SSH terminal:** the S3 bootstrap (`scripts/bootstrap.js`; the setup link is printed only there). **Me:** add the `compose.auth.yaml` line, `up -d nvr-viewer`. **The user, in the browser:** Basic Auth, the setup link, a password, TOTP, the recovery codes.
5. **Checks** (about 20 min, no recorder writes): the S1–S3 checks and the recorder checks in 15.4. Then the user tests freely: the platform console → MoreYeahs → invite its Owner, members, roles, sharing.

**Rollback at any point** (about 2 min, nothing lost from before the deploy): `sudo cp -p .env.bak-$ts .env && sudo docker tag nvr-viewer:vm-20261222c nvr-viewer:latest && sudo docker compose up -d --remove-orphans`, plus the Caddyfile from `Caddyfile.bak-$ts` if wanted. The old app reads the JSON files, which `migrate:json` only reads: it never changes or deletes them, and only adds the `MIGRATED_TO_PG` marker (the old app just warns about it). Anything created in the new build (users, orgs, shares) stays in the Postgres volume and is not seen by the old app.

### 15.4b Applied: the one-session test deploy (2026-12-22, approved by the user)

Commit `568e6b4` (app and deploy files identical to `54dd02e`, where S0 passed: `npm test` 2972/0 fail, `test:pg` 353/353, `selftest.sh` PASS, CSP hash matches). Before: `nvr-viewer:vm-20261222c` (JSON, no sign-in), `isup-gateway:latest` = `vm-20261222`, Caddy Basic Auth; all healthy; 6.6 GB memory available, 22 GB disk free. The VM's `compose.yaml` keeps its own lines (`NVR_APP_CPPLUS_PLAYBACK`, `NVR_APP_CPPLUS_WRITES` = 1, approved 2026-12-22): this deploy only adds overlay files.

- Build: `/opt/nvr-platform/build` (700) from `git archive 568e6b4`; image `nvr-viewer:vm-20261222d` built (uid 10001, Node 24.24.0, migrations to 0033). `:latest` stayed `vm-20261222c` until the migrations.
- Backup (S1 step 1): `/root/nvr-backup-20261222T163121Z/` (`nvr-viewer-data.tgz` 17 KB, `opt.tgz` 5 KB without the build folder); `.env.bak-20261222T163121Z`, `Caddyfile.bak-20261222T163121Z` next to the originals.
- Files (S1 step 2): `/opt/nvr-platform/postgres/` (init.sql, pg_hba.conf 644; backup.sh, restore-drill.sh 755; root); `compose.postgres.yaml`, `compose.proxy-secret.yaml`, `compose.postgres-app.yaml`, `compose.auth.yaml` (644, root); image `postgres:18-alpine@sha256:8b91ad9f…` pulled.
- Secrets (S1 step 3), in `/opt/nvr-platform/secrets/`, none printed: `pg_superuser`, `pg_owner`, `pg_app`, `pg_system`, `pg_backup` (70:70, 0400); `db_app_url`, `db_system_url`, `db_migrate_url`, `nvr_master_key` (10001:10001, 0400); `proxy_secret` (10001:0, 0440). A copy of the master key is kept off the VM on the user's PC (user-only access; sha256 checked against the VM's).
- Caddyfile: only the app's `reverse_proxy` line changed, to add `header_up X-Nvr-Proxy-Secret {file./run/secrets/proxy_secret}`. `.env`: `COMPOSE_FILE=compose.yaml:compose.postgres.yaml:compose.proxy-secret.yaml` appended; `config -q` OK.
- Postgres: `nvr-postgres` healthy on first start; roles as designed (`nvr_app` no BYPASSRLS, `nvr_system` and `nvr_backup` BYPASSRLS). Migrations (`nvr-viewer:latest` retagged to `vm-20261222d` first, because `nvr-migrate` uses `:latest`): 23 applied, schema at 33.
- S1 step 5, `docker compose up -d`: `nvr-viewer`, `nvr-caddy` recreated; `nvr-postgres-backup` and volume `nvr-backups` created; `isup-gateway` untouched (up 7 h). All healthy. Log: "Proxy trust on"; CP Plus NVR001 registered over Auto Connect; playback and writes flags as before. A failed Auto Connect from an unknown internet address (scanner on port 7000) was refused, as before.
- Checks: caddy → app without the secret 403; with the secret but a wrong Host 403 (the Host check); with the secret and the site's Host: `/api/status` 200, `/api/nvrs` 200, `/lab-findings/stats` 404. Through the site name without Basic Auth: `/nvr/` and `/nvr/api/nvrs` 401. Both recorders `online` (Hikvision J13218363 51 ms, CP Plus NVR001 64 ms), camera lists served. `backup.sh once`: ok, 206 KB dump in `daily/`. `restore-drill.sh`: PASS (schema 33, 49 tables). Note: the drill reads stdin, so run it on its own, not inside a piped script.
- Cleanup: `/opt/nvr-platform/build` removed; build cache pruned (496 MB). Images kept for rollback: `vm-20261222c` and older. After S1: 21 GB disk free, 6.7 GB memory available.
- S2 (the switch to Postgres): backup `/root/nvr-backup-20261222T163639Z/nvr-viewer-data.tgz` (0600) and a dump `daily/nvr-20261222T163640Z.dump`; `.env.bak-20261222T163639Z`. App stopped; `:compose.postgres-app.yaml` appended to `COMPOSE_FILE`; `config -q` OK; `nvr-migrate`: 0 applied, schema 33. `migrate:json --data /data` (clips at the default `/data/clips`, so no `--clips`): dry run, then the real run: recorders 2 added, settings changes 7, settings snapshots 14; views, tours, bookmarks, clips, evidence and live alerts 0 (none in JSON); "Verified: identical. Marker written." The legacy `NVR_APP_CPPLUS_WRITES=1` became the MoreYeahs override `settings.writeCpplus` (playback is in the plan, no override needed). The JSON files are unchanged, plus the marker `MIGRATED_TO_PG`.
- After S2: log "Storage: Postgres; sign-in off"; org `moreyeahs|business|enterprise|active`; both recorders `online` with their saved logins (camera lists served); the CP Plus certificate approval kept (same fingerprint); settings backups listed (6 + 8 = 14); views, tours, bookmarks, clips routes 200. NVR001 back over Auto Connect 10 s after the start.
- S3, a wrong first try (mine): I added `compose.auth.yaml` before the bootstrap, to avoid a restart while the setup link waits. The app refused to start, by design ("NVR_APP_AUTH=required needs the platform org: run scripts/bootstrap.js with auth off first") and restarted in a loop; `.env` was put back from `.env.bak-20261222T-s3` (the S3 copy, taken after the S3 dump `daily/nvr-20261222T163824Z.dump`). The site was down about 50 s (16:38:25–16:39:16 UTC, behind Basic Auth); healthy again, NVR001 back. Back to the approved order: the bootstrap first, then the auth overlay.
- S3 (sign-in required, Basic Auth kept): `scripts/bootstrap.js` run by me at the user's request (super admin `admin@moreyeahs.com`, name "Moreyeahs"): exit 0. Its output (the setup link) went only to `/root/nvr-setup-link.txt` (0600), was copied to a user-only file on the user's PC and shredded on the VM; the PC copy was deleted once the setup was done. Then the dump `daily/nvr-20261222T164416Z.dump`, `:compose.auth.yaml` appended to `COMPOSE_FILE` (`config -q` OK; `NVR_APP_AUTH=required`, `NVR_APP_PUBLIC_URL=https://3.110.37.141/nvr`, `NVR_APP_MAIL=dev` to `/data/mail-outbox.log`), `up -d nvr-viewer`: healthy, "Storage: Postgres; sign-in required", NVR001 back after 10 s. The user opened the link (Basic Auth first), set the password and TOTP.
- After S3: one user, active, with a password, TOTP and 10 recovery codes; Owner of `platform` and (first super admin, MoreYeahs had no Owner) of `moreyeahs`; one platform staff row. Without a session the app answers 401 (`/api/nvrs`), `/api/auth/methods` 200, `/lab-findings/stats` 404; without Basic Auth 401. The user decided no separate MoreYeahs admin is needed for now (the super admin reaches MoreYeahs).
- Found after S3: `audit write failed for apiKeys.manage` / `shareLinks.manage` (3 times, the user opening those pages). Route rows are named after the permission and four permissions are camelCase; the app's check and migration 0010's check accept lower case only, so those rows were lost (the requests themselves worked). Fixed on the PC (`src/audit/entry.js` `actionOf`: `api_keys.manage`, `share_links.manage`, `grants.cross_org`, `recorders.approve_certificate`); it reaches the VM only with the next approved deploy.
- The audit fix and S5, approved by the user the same day ("this is a test server for now, we do not have any real user here"; the 3-day soak skipped by the user's decision). Before: `npm test` 2973 tests 0 fail; `npm run test:pg` 354/354. Backup `/root/nvr-backup-20261222T170553Z/` (data tgz, 0600), dump `daily/nvr-20261222T170553Z.dump`, `.env.bak-20261222T170553Z`, `Caddyfile.bak-20261222T170553Z`. Image `nvr-viewer:vm-20261222e` (= `:latest`) from `git archive de45f72:nvr-viewer` (uid 10001, Node 24.24.0, migrations to 0033); `nvr-migrate` 0 applied; `up -d nvr-viewer` healthy, NVR001 back after 10 s.
- S5: the four lines of the `basic_auth` block (and its comment) removed from `handle /nvr/*`; the file rewritten in place (the bind mount keeps its inode); `caddy validate` OK; `docker compose restart caddy`. From the internet: `/` 302, `/nvr/` 200 (the sign-in page, no Basic Auth prompt), `/nvr/api/nvrs` 401, `/nvr/api/platform/orgs` 401, `/nvr/api/auth/methods` 200, `/nvr/lab-findings/stats` 404; CSP, nosniff and SAMEORIGIN headers still sent. Rollback: `sudo cp -p Caddyfile.bak-20261222T170553Z Caddyfile && sudo docker compose restart caddy`. `secrets/basicauth.caddy` and its compose.yaml mount stay for now (unused). The VM's Caddyfile now differs from the repo's (the proxy-secret line, no Basic Auth), as its compose.yaml already did; the repo's stays the starting point of the staged plan.
- Cleanup: build folder removed, build cache pruned (496 MB). 21 GB disk free, 6.6 GB memory available. Rollback images kept: `vm-20261222d`, `vm-20261222c` and older.

### 15.4c Applied: the UI layout and the permission list (2026-12-23, approved by the user)

Commits `165d47b` (GET /api/permissions leaves out features off on this server, the AI lab without `NVR_APP_LAB`, and platform-only features outside the platform org) and `48f15d9` (full-width layouts, Roles side by side, Home camera board). No migrations, `index.html` unchanged (CSP hash as before), no deploy-file changes. Before: `npm test` 2968 pass, 1 timing flake in `lab-watch.test.js` (18/18 on three reruns alone); `npm run test:pg` 354/354.

- Backup `/root/nvr-backup-20261223T133844Z/` (data tgz, 0600), dump `daily/nvr-20261223T133844Z.dump`, `.env.bak-20261223T133844Z`, `Caddyfile.bak-20261223T133844Z` (neither file changed).
- Image `nvr-viewer:vm-20261223a` (= `:latest`) from `git archive 48f15d9:nvr-viewer` (uid 10001, Node 24.24.0, migrations to 0033); `nvr-migrate` 0 applied; `up -d nvr-viewer` healthy in 8 s; NVR001 back over Auto Connect after 10 s; the gateway (untouched) lists J13218363 connected. Inside the app `serverOffFeatures` = `ai.lab`.
- From the internet: `/` 302, `/nvr/` 200, `/nvr/api/nvrs` and `/nvr/api/permissions` 401, `/nvr/api/auth/methods` 200, `/nvr/lab-findings/stats` 404; CSP, nosniff, SAMEORIGIN sent; the new `css/shell.css` served.
- Cleanup: build folder removed, build cache pruned (496 MB). 20 GB disk free, 6.6 GB memory available.
- Rollback: `sudo docker tag nvr-viewer:vm-20261222e nvr-viewer:latest && sudo docker compose up -d nvr-viewer` (no data change to undo).

### 15.4d Applied: the invite-list fix (2026-12-23, approved by the user)

Commit `5310971` (an Owner is offered Owner and Admin when inviting). No migrations, no deploy-file changes.

- Backup `/root/nvr-backup-20261223T142325Z/`, dump `daily/nvr-20261223T142326Z.dump`, `.env.bak-20261223T142325Z`, `Caddyfile.bak-20261223T142325Z` (neither file changed).
- Image `nvr-viewer:vm-20261223b` (= `:latest`) from `git archive 5310971:nvr-viewer`; `nvr-migrate` 0 applied; healthy; NVR001 back after 10 s; the gateway (untouched) lists J13218363; `/nvr/` 200, `/nvr/api/nvrs` 401; the fixed `members-model.js` served. Build folder removed (build cache not pruned).
- Rollback: `sudo docker tag nvr-viewer:vm-20261223a nvr-viewer:latest && sudo docker compose up -d nvr-viewer`.

### 15.4e Temporary test changes (2026-12-23, approved by the user; nothing left on the server)

- **Recorder outage test:** `DOCKER-USER` DROP rules for tcp 7000 (120 s), then tcp 7660-7662 and udp 7660 (100 s), added and removed by one-off `systemd-run --collect` units `nvr-test-outage-cpp` and `nvr-test-outage-hik`. Checked afterwards: `DOCKER-USER` is empty again, both recorders online.
- **Settings test:** camera 1 brightness 50 -> 51 -> 50 on J13218363 and on NVR001; every setting read back as before. The change records stay in the app's settings history.
- **Test data in the app until the user asks for its removal:** TEST Org, members TEST Admin, TEST Viewer and TEST Guard, roles "TEST No access", "TEST Live one" and "TEST Recordings one". Audit rows stay.

### 15.4f Viewer updates (2026-12-23, approved by the user: "resolve everything please and deploy once everything is done")

| Image | Commit | What |
|---|---|---|
| `vm-20261223c` (`8a8761b55b9c`) | `e5489ff` | Members' video fix, invite and give access per place, usage counts, small fixes. Migration 0034 (one nullable column on `app.invitations`), schema at 34 |
| `vm-20261223d` (`ae71e7b752f6`) | `386681c` | Right cameras and recorder status for someone given only live or only recordings. No migration |
| `vm-20261223e` (`3913e91e8bfe`) | `3b2e412` | Plain words and no dead buttons for the same people. Screen files only |
| `vm-20261223f` (= `latest`) | `39ead66` | Every new organisation gets its encryption key; startup made the missing one of TEST Org (one row in `app.org_keys`). No migration; a dump was taken just before |

- **Backups:** `/root/nvr-backup-20261223T151456Z/` and `/root/nvr-backup-20261223T153206Z/`, dumps `daily/nvr-20261223T151456Z.dump` and `daily/nvr-20261223T153206Z.dump`, `.env.bak-20261223T151456Z`, `Caddyfile.bak-20261223T151456Z`. Build folders removed.
- **Undo:** in `/opt/nvr-platform`: `sudo docker tag nvr-viewer:vm-20261223b nvr-viewer:latest && sudo docker compose up -d nvr-viewer`. The new column can stay.
- **More test data until the user asks for its removal:** member TEST Invited (MoreYeahs and TEST Org), roles "Live", "Recordings" and "Live, recordings" (made by giving access). TEST Org's rules (2FA for everyone, support approval) were switched on and off again.
- **Known:** when many streams start in the same second the Hikvision recorder sometimes misses one; the player asks again by itself. Seven cameras (3, 6, 12, 14, 23, 24, 28) send no video from the recorder.

### 15.4g The desktop app offered for download (2026-12-23, approved by the user)

Image `nvr-viewer:vm-20261223g` (`70d21444381d`, = `:latest`) from `git archive e448d78:nvr-viewer` (branch `feat/desktop-app`). No migration (schema 34), same CSP hash.

- **New on the VM:** `/opt/nvr-platform/desktop-app/` (755; `NVR-Viewer-Setup-1.0.1.exe`, 148 MB, and `release.json` with its signature; 644, root) and `compose.desktop-app.yaml`, appended to `COMPOSE_FILE` in `.env`. It mounts that folder read-only and sets `NVR_APP_DESKTOP_DIR` and `NVR_APP_LOCAL_RECORDERS=0`.
- **Backups:** `/root/nvr-backup-20261223T180031Z/`, dump `daily/nvr-20261223T180041Z.dump`, `.env.bak-20261223T180031Z`, `Caddyfile.bak-20261223T180031Z` (Caddyfile not changed). Build folder removed.
- **Checks:** healthy in 8 s; both recorders online; without a session the offer and the download answer 401; downloaded through the website as TEST Viewer, SHA-256 identical to the file built.
- **CP Plus NVR001, "Watch from anywhere" on the real recorder:** Auto Connect ID changed to its serial number and put back, from the PC on its network; off the server for 11 s, back with the same settings.
- **A newer version:** raise the version in `desktop/package.json`, `npm run dist`, copy both files from `desktop/dist/release/` into the folder, the installer first and `release.json` last. No restart needed. The signing key stays on the PC only.
- **Undo:** `sudo cp -p .env.bak-20261223T180031Z .env && sudo docker tag nvr-viewer:vm-20261223f nvr-viewer:latest && sudo docker compose up -d nvr-viewer`; removal: also delete the folder and the overlay file.

### 15.4h The domain nvr.moreyeahs.com, and app 1.0.2 (2026-12-23 19:41 UTC, approved by the user)

Image `nvr-viewer:vm-20261224a` (`9526f8357e55`, = `:latest`) from `git archive 1278ac1:nvr-viewer`. No migration (schema 34), same CSP hash. Config from commit `45c21ec`.

- **Changed:** `.env`: `DOMAIN=nvr.moreyeahs.com`, `:compose.domain.yaml` appended to `COMPOSE_FILE`; `TLS_EMAIL` stays empty (only for optional notices). New `Caddyfile` and `compose.domain.yaml` (root 644). Only nvr-viewer and nvr-caddy were recreated; the ISUP gateway and Postgres kept running.
- **Now:** the domain has a Let's Encrypt certificate that Caddy renews by itself (needs port 80 open and the A record right), HSTS 30 days, passkeys on. `https://3.110.37.141/nvr/` still answers with its own certificate: apps 1.0.1 use it. The IP certificate must stay until every app is on 1.0.2 or later. `ISUP_PUBLIC_IP` stays the IP: the gateway tells Hikvision recorders where to send video.
- **App 1.0.2** in `/opt/nvr-platform/desktop-app/` (SHA-256 `ebbd7fc3…f48f0`), it uses the domain. `NVR-Viewer-Setup-1.0.1.exe` is still there for going back.
- **Backups:** `/root/nvr-backup-20261223T194058Z/` (data, `release-1.0.1.json`), dump `daily/nvr-20261223T194058Z.dump`, `.env.bak-20261223T194058Z`, `Caddyfile.bak-20261223T194058Z`. Build folder and /tmp files removed.
- **Checks:** both recorders online (CP Plus back in 10 s); live video from both over the domain; read-only permission sweep gives the same answers on the domain and the IP; the 1.0.1 code accepts the 1.0.2 release; a separate copy of the app on the domain: sign-in page and all help checks fine. Not tried: a real 1.0.1 → 1.0.2 install; a recorder set to dial the name instead of the IP.
- **Risk:** the VM has no Elastic IP. A stop and start in AWS gives it another address, and the domain and both recorders then point at the old one.
- **Undo:** in `/opt/nvr-platform`: `sudo cp -p .env.bak-20261223T194058Z .env && sudo cp -p Caddyfile.bak-20261223T194058Z Caddyfile && sudo docker tag nvr-viewer:vm-20261223g nvr-viewer:latest && sudo docker compose up -d nvr-viewer caddy`. App: put `release-1.0.1.json` back as `desktop-app/release.json`. Apps already on 1.0.2 need the domain, so undo the site only if none is.
- **Fix, 20:10 UTC the same day:** image `nvr-viewer:vm-20261224b` (`d5203612a358`, = `:latest`) from commit `02b0c8b`. With `vm-20261224a` every signed-out page reloaded without end in a browser (it asked `/api/status`, which needs a session); **do not go back to `vm-20261224a`**, use `vm-20261223g`. Only nvr-viewer was recreated. Checked in a real browser on the domain: each signed-out page loads once.

### 15.4i App 1.0.3 (2026-12-24 11:22 UTC, approved by the user)

- **Changed:** only `/opt/nvr-platform/desktop-app/`: `NVR-Viewer-Setup-1.0.3.exe` added (SHA-256 `e46ee92c...73b2c`, commit `9df4827`) and `release.json` replaced. No container was restarted; the website keeps image `vm-20261224b`.
- **Backup:** `/root/nvr-backup-20261224T112246Z/release-1.0.2.json`. The 1.0.1 and 1.0.2 installers are still there. /tmp files removed.
- **Undo:** put that file back as `desktop-app/release.json` (root, 644). Apps already on 1.0.3 stay on it.

### 15.4j Website update and app 1.0.4 (2026-12-24 12:31 UTC, approved by the user)

- **Website:** image `nvr-viewer:vm-20261224c` (`4681f130e37d`, = `:latest`) from `git archive af569c8:nvr-viewer`. No migration, no settings change; only nvr-viewer was recreated. CP Plus back after 10 s without a new approval; the ISUP gateway was not touched.
- **App 1.0.4** in `/opt/nvr-platform/desktop-app/` (SHA-256 `699602b3...4d2ea`). 1.0.1 to 1.0.3 installers are still there. /tmp files and the build folder removed.
- **Recorders now:** both were connected with "Watch from anywhere" from the app, by the domain name: Hikvision J13218363 = `392e0f88` "Moreyeahs" with its own key (it needed a 12 character key and a restart), CP Plus `LNRT6XNE7YJK3STQ` = `4d4f47fc`. The old entries `69ad3db5` and `8bf6a946` were removed by the user.
- **Backup:** `/root/nvr-backup-20261224T123126Z/release-1.0.3.json`.
- **Undo:** website: `cd /opt/nvr-platform && sudo docker tag nvr-viewer:vm-20261224b nvr-viewer:latest && sudo docker compose up -d nvr-viewer`. App: put that file back as `desktop-app/release.json`; apps already on 1.0.4 stay on it.

### 15.4k The new recordings player, and app 1.0.5 (2026-12-24 17:03 to 17:21 UTC, approved by the user)

- **Website:** image `nvr-viewer:vm-20261224e` (`bd46d740f173`, = `:latest`) from `git archive c74c9a3:nvr-viewer` (branch `feat/recordings-player`); `vm-20261224d` (`1c2f9d8`) ran for 14 minutes before it. Migration 0035 (`app.recorders.camera_angles`), schema at 35. Only nvr-viewer was recreated; the ISUP gateway, Caddy and Postgres kept running.
- **Settings:** one line added to `compose.yaml`: `NVR_APP_PREVIEWS: "1"` (`compose.yaml.bak-20261224T171724Z` is the one before).
- **New in the data volume:** `/data/kept` (recordings being watched, 15 minutes, at most 4 GB) and `/data/previews` (timeline pictures, 7 days, at most 2 GB). Leave both out of a backup of the volume (`--exclude=./kept --exclude=./previews`).
- **Data written:** other angles of the Hikvision `392e0f88`: cameras 4 and 13, 13 and 15, 16 and 18.
- **App 1.0.5** in `/opt/nvr-platform/desktop-app/` (SHA-256 `c96c92a8...bb69`). Older installers are still there.
- **Measured on the real recorders:** first picture 2 s (Hikvision) and 0.5 s (CP Plus); 2x, 4x and 8x exact with 1 to 4 minutes loaded ahead, over a line of 20 to 25 Mbit/s. On a line of 1 to 2 Mbit/s only normal speed keeps up. Two conversions to H.264 at once take 3.7 of the 4 cores (since `e` at low priority). Previews: 21 pictures in the first minutes, no lasting growth of the gateway's memory.
- **Backup:** `/root/nvr-backup-20261224T170254Z/` (data, `compose.yaml`, `release-1.0.4.json`), dump `daily/nvr-20261224T170254Z.dump`, `.env.bak-20261224T170254Z`.
- **Undo:** `cd /opt/nvr-platform && sudo cp -p compose.yaml.bak-20261224T171724Z compose.yaml && sudo docker tag nvr-viewer:vm-20261224c nvr-viewer:latest && sudo docker compose up -d nvr-viewer`. The new column can stay. App: put `release-1.0.4.json` back as `desktop-app/release.json`.

### 15.4l Go to a time, app 1.0.6, and old versions deleted (2026-12-24 17:38 UTC, approved by the user)

- **Website:** image `nvr-viewer:vm-20261224f` (`b6e045524a5f`, = `:latest`) from `git archive 13c5b45:nvr-viewer`. Screen files only, no migration (schema 35), no settings change; only nvr-viewer was recreated. CP Plus back after 8 s.
- **App 1.0.6** in `/opt/nvr-platform/desktop-app/` (SHA-256 `5bca7dc2...21ab8`).
- **Deleted (approved):** images `nvr-viewer:vm-20261221` to `vm-20261224b` (15), `isup-gateway:vm-20261221`, installers 1.0.1 to 1.0.3. Disk 11 GB used before, 5.3 GB after (5.6 GB with 1.0.6 added), 23 GB free. Undo steps of the older sections that name those images or installers no longer work; to go back that far, build the commit again.
- **Kept for going back:** `vm-20261224c`, `d`, `e`, `isup-gateway:vm-20261222`, installers 1.0.4 and 1.0.5.
- **Backup:** `/root/nvr-backup-20261224T173826Z/` (data without clips, kept and previews; `compose.yaml`; `release-1.0.5.json`), dump `daily/nvr-20261224T173826Z.dump`.
- **Undo:** `cd /opt/nvr-platform && sudo docker tag nvr-viewer:vm-20261224e nvr-viewer:latest && sudo docker compose up -d nvr-viewer`. App: put `release-1.0.5.json` back as `desktop-app/release.json`.

### 15.4m One live camera fills a phone, passkeys off (2026-12-28 11:43 UTC, approved by the user)

- **Website:** image `nvr-viewer:vm-20261228a` (`5c0fa5207fdd`, = `:latest`) from `git archive e560471:nvr-viewer`. No migration (schema 35); only nvr-viewer was recreated, healthy after 7 s.
- **Settings:** `NVR_APP_WEBAUTHN_RP_ID` is commented out in `compose.domain.yaml`, so passkeys are off (`/api/auth/methods` says `passkeys: false`). One Super Admin had made a passkey 6 minutes before; it stays in the database, unused, and that person has a password and an authenticator app. Two Super Admins, both with an authenticator app.
- **App:** 1.0.6 stays the published one; 1.0.7 is prepared, not built.
- **Backup:** `/root/nvr-backup-20261228T*/` (`data.tgz` without clips, kept and previews; `nvr.dump`; `compose.domain.yaml`).
- **Undo:** `cd /opt/nvr-platform && sudo docker tag nvr-viewer:vm-20261224f nvr-viewer:latest && sudo docker compose up -d nvr-viewer`; for passkeys, put `compose.domain.yaml` from the backup back first.

### 15.5 Restore a dump, removal

- **Restore a dump** (data loss in Postgres): stop nvr-viewer; `sudo docker compose stop postgres-backup`; restore the chosen `daily/…dump` into a fresh database (the roles exist already on the live cluster): as `postgres` on the socket (`sudo docker exec -i nvr-postgres …`) `dropdb nvr`, `createdb nvr`, then re-run the database part of `init.sql` (`revoke all on database nvr from public; grant connect on database nvr to nvr_owner, nvr_app, nvr_system, nvr_backup; grant create on database nvr to nvr_owner; create extension if not exists citext;`), then pipe the dump in: `sudo cat /var/lib/docker/volumes/nvr-backups/_data/daily/<file> | sudo docker exec -i nvr-postgres pg_restore -U postgres -d nvr --exit-on-error --single-transaction`; `sudo docker compose run --rm nvr-migrate`; start nvr-viewer and postgres-backup. The master key must be the one the dump was made with. There is no point-in-time recovery on this VM (spec §15.4).
- **Weekly copy off the box** (with section 6's): `ssh -i ~/.ssh/poc.pem ubuntu@3.110.37.141 'sudo tar cf - -C /var/lib/docker/volumes/nvr-backups/_data daily weekly' > nvr-pg-dumps-<UTC>.tar` into a user-only folder on the PC, apart from the master key.
- **Postgres removed altogether** (before S3 only; after S3 the users live there): undo S2, then `sudo cp -p .env.bak-<S1 ts> .env`, `sudo docker compose up -d --remove-orphans`; after copying the dumps off: `sudo docker volume rm nvr-postgres-data nvr-backups`, `sudo rm -r /opt/nvr-platform/postgres /opt/nvr-platform/compose.{postgres,proxy-secret,postgres-app,auth}.yaml`, `sudo rm /opt/nvr-platform/secrets/{pg_superuser,pg_owner,pg_app,pg_system,pg_backup,db_app_url,db_system_url,db_migrate_url,nvr_master_key,proxy_secret}`, `sudo docker rmi postgres:18-alpine@sha256:8b91ad9f…`.
- **Section 7 (removal) once applied:** add `sudo docker volume rm nvr-postgres-data nvr-backups` and the postgres image; `docker compose down --volumes` with the overlays on removes them too (they carry compose labels).
