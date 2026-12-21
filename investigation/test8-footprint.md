# test8.logimeter.com: what our NVR platform has put on the server

This file lists everything our NVR platform has added to test8, so it can all be removed later without touching anything else on the server. **Update the change log (section 5) before and after every deploy to test8.**

## 1. Date and method

- **Taken:** 2026-12-21, about 10:00 UTC. The server clock is SAST (UTC+2), so server file times below are SAST unless marked UTC.
- **Server:** test8, Ubuntu 22.04.5, Docker with Compose v2.27.0. The buildx CLI plugin is not installed.
- **How it was gathered:** read-only commands over SSH as root. Nothing was written, restarted, installed or edited on test8.
  - Docker: `docker ps -a`, `docker images`, `docker volume ls`, `docker network ls/inspect`, `docker inspect` (env var names only, values stripped), `docker system df -v`.
  - Files: `ls -la` and `du` on /opt, plus `find / -xdev` for files named nvr, isup, go2rtc, cpplus or hikvision, and for files changed since 2026-12-17.
  - Apache: `apache2ctl -S`, and grep of /etc/apache2 for our ports and names.
  - Network and firewall: `ss -ltnup`, `ufw status verbose`, `iptables -S`, `iptables -t nat -S`, `nft list ruleset`.
  - Scheduled jobs, services and accounts: crontab, /etc/cron*, systemd units and timers, /etc/passwd and /etc/group.
  - Packages: apt history and dpkg logs since 2026-12-17.
- **Local sources checked:**
  - `isup-gateway/deploy/compose.server.yaml` and `isup-gateway/Dockerfile`;
  - `nvr-viewer/Dockerfile`, `nvr-viewer/docker-compose*.yml` and `nvr-viewer/deploy/apache-nvr-viewer.conf`;
  - memory notes hikvision-isup-capture.md, nvr-audio-ptz.md and cpplus-video-autoconnect.md.
- **Secrets are not in this file.** It holds no tokens, keys, passwords, env values or htpasswd hashes. Files that contain secrets are listed by path, owner and mode only.

## 2. Everything that is ours, with removal commands

### 2a. Inventory

| # | Type | Name / path | Purpose | How it got there | Size | Notes |
|---|------|-------------|---------|------------------|------|-------|
| C1 | Container | `nvr-viewer` (id 9051c351bdeb…) | NVR Viewer web app: Node, go2rtc and ffmpeg | Plain `docker run` with no compose labels. Current container created 2026-12-19 13:30 UTC (the "sound" deploy). | 164K of logs | Restart policy `unless-stopped`. Network `nvr-isup`, no other networks. Ports `0.0.0.0:7000->7000/tcp` (CP Plus Auto Connect, also on [::]) and `127.0.0.1:8787->8787/tcp` (web UI). Mount: volume `nvr-viewer-data` → `/data`. Env names: NVR_APP_ISUP_GATEWAY_URL, NVR_APP_ISUP_GATEWAY_TOKEN, NVR_APP_ISUP_PORT, NVR_APP_BASE_PATH, NVR_APP_ALLOWED_HOSTS, NVR_APP_HOST, NVR_APP_PORT, NVR_APP_AUTOCONNECT_PORT, NVR_APP_DATA, plus Node defaults. Internal-only listeners inside the container (not published): go2rtc 1984, RTSP 8554, sound relay 8788. |
| C2 | Container | `isup-gateway` (id 04cfba656858…) | Hikvision ISUP 5.0 gateway (CMS registration and video SMS) | `docker compose -f /opt/isup-gateway/deploy/compose.server.yaml up -d --build` (compose project `isup-gateway`). Created 2026-12-19 12:24 UTC (the "keys" deploy). | 352K of logs | Restart `unless-stopped`, read-only root filesystem, cap_drop ALL, no-new-privileges, 4 GB memory limit, tmpfs /tmp, runs as user `isup`. Ports `0.0.0.0:7660/tcp`, `0.0.0.0:7660/udp` and `0.0.0.0:7661/tcp` (also on [::]). **7662 is not published by the running container**, although the local compose file has it, so the next gateway deploy will add 7662. The API on 8081 is only reachable on the `nvr-isup` network; it is not published on the host. Env names: ISUP_PUBLIC_IP, ISUP_DEVICES, GATEWAY_TOKEN, ISUP_KEY. |
| I1 | Image | `nvr-viewer:latest` (7bbd6e71db5b) | Image the running app uses | Built from /opt/nvr-viewer on 2026-12-19 13:30 UTC | 681 MB (shares layers) | Base `node:20-bookworm-slim` was already on the host before us (2026-04-22). **Do not remove the base image.** |
| I2 | Image | `nvr-viewer:prev` (e5bf3e52fe7b) | Rollback image | Re-tagged at the 2026-12-19 deploys | 681 MB (shared) | |
| I3 | Image | `isup-gateway:latest` (d41f5be19fe3) | Image the running gateway uses | compose build, 2026-12-19 12:24 UTC | 560 MB (shared) | Built in stages from `gcc:12` and `debian:bookworm-slim`. Neither is tagged on the host; they are only in the build cache (see B1). |
| I4 | Image | `isup-gateway:prev` (3f66b537db2d) | Rollback image | 2026-12-19 11:05 UTC | 560 MB (shared) | |
| I5 | Images (untagged) | 31 old builds of ours, listed in 2b step 3 | Leftovers from earlier deploys | Every rebuild of 2026-12-18 and 2026-12-19 | Shared layers; measure with `docker system df` before and after | Identified by `WorkingDir=/app` plus `Cmd=["node","src/server.js"]` (30 nvr-viewer builds), or by `/opt/isup/lib` plus `/opt/isup/isup-gateway` (1 gateway build: 260d9e012fd9), all created 2026-12-18 18:04 UTC to 2026-12-19 13:25 UTC. **Never use `docker image prune`.** The host has 19 other untagged images that belong to other projects (gunicorn builds and 2025–2026 node builds). |
| N1 | Docker network | `nvr-isup` (f87a1d2c28fc, bridge, 172.22.0.0/16, interface br-f87a1d2c28fc) | Private link between nvr-viewer and isup-gateway | `docker network create nvr-isup`, 2026-12-19 10:55 UTC | — | Only our two containers are on it. |
| V1 | Docker volume | `nvr-viewer-data` → /var/lib/docker/volumes/nvr-viewer-data/_data | App data: `nvrs.json` (saved recorders, which include recorder logins and ISUP keys) and `go2rtc.yaml` (generated) | First nvr-viewer deploy, 2026-12-18 18:04 UTC | 20K | Both files are root-owned, mode 600. No `views.json` exists yet. Only nvr-viewer uses the volume. |
| D1 | Directory | `/opt/nvr-viewer` | Build context for nvr-viewer: Dockerfile, .dockerignore, package*.json, public/, src/, scripts/ | Uploaded at each deploy from 2026-12-18. Owner uid 197609 comes from the Windows tar. | 968K | Contains `isup.env` (root, mode 600, **secret**) and `env-before-isup-20261219T1055.json` (mode 600, saved env). There are also 10 deploy logs, `container-before-<name>-<time>.log`; only 2 are mode 600 (`-keys-`, `-sound-`) and 8 are mode 644. Some 644 logs contain go2rtc source URLs with a `?token=` value. It is **not** the gateway token (checked by comparison, nothing printed), but still treat these logs as sensitive. |
| D2 | Directory | `/opt/isup-gateway` | Build context and deploy files for the gateway: Dockerfile, .dockerignore, README.md, gateway.env.example, deploy/compose.server.yaml, sdk/ (Hikvision ISUP SDK .so files plus PROVENANCE.txt), src/, third_party/ (httplib.h) | 2026-12-19 10:24–12:24 UTC | 20M | Contains `gateway.env` (root, mode 600, **secret**) and `container-before-keys-20261219-175349.log` (mode 600). |
| D3 | Directory | `/opt/isup-capture` | **Leftover** from the old passive `isup-capture` experiment. Its container was already removed. | 2026-12-18 ~19:30 UTC | 12K | Contains `isup-capture.js` and `isup-key.txt` (root, mode 600, **secret**: the old test ISUP key). Nothing uses it now, so it can be removed any time. |
| A1 | Apache conf | `/etc/apache2/conf-available/nvr-viewer.conf` (root:root 644) | Serves `/nvr/` through a proxy to 127.0.0.1:8787 (HTTP and WebSocket), with Basic Auth and a `RedirectMatch ^/nvr$` | Initial deploy, 2026-12-18 18:28 UTC | 1 KB | It is a **separate file of ours**; no existing vhost was edited. It is global server config, so `/nvr` answers on every name this Apache serves (test8, demo and *.logimeter.com). The app itself accepts only the host test8.logimeter.com. |
| A2 | Symlink | `/etc/apache2/conf-enabled/nvr-viewer.conf` → `../conf-available/nvr-viewer.conf` | Created by `a2enconf nvr-viewer` | 2026-12-18 18:28 UTC | — | |
| A3 | State marker | `/var/lib/apache2/conf/enabled_by_admin/nvr-viewer` (empty file) | a2enconf bookkeeping | 2026-12-18 18:28 UTC | 0 | `a2disconf -p` removes it. |
| A4 | Auth file | `/etc/apache2/nvr-viewer.htpasswd` (root:www-data 640) | Basic Auth login for /nvr; one user, `nvradmin` | 2026-12-18 18:28 UTC | 70 B | **Secret** (contains a password hash). |
| P1 | Host ports | 7000/tcp, 7660/tcp, 7660/udp and 7661/tcp on all addresses (IPv4 and IPv6), plus 127.0.0.1:8787 | Recorders dial in on 7000, 7660 and 7661; Apache reaches the app on 8787 | docker-proxy, published by C1 and C2 | — | Freed automatically when the containers are removed. **127.0.0.1:8081 on the host is NOT ours**; it belongs to `julie-voice-lead-xtracker`. |
| F1 | iptables rules (Docker-managed) | DNAT and ACCEPT rules in chain `DOCKER` for 7000, 7660 (tcp and udp), 7661 and 8787 toward 172.22.0.2 and .3, plus `POSTROUTING -s 172.22.0.0/16 … MASQUERADE` | Created by Docker for the published ports and the nvr-isup bridge | Automatic | — | **Do not delete these by hand.** Docker removes them when the containers and the network are removed. No ufw rules of ours were added, and the ruleset has no nftables or DOCKER-USER rules of ours. Docker-published ports bypass ufw, which is why 7000, 7660 and 7661 are reachable without ufw rules. |
| B1 | Docker build cache | Part of the host's total build cache (137 entries, 24 GB) | Layers from our builds, including the `gcc:12` and `debian:bookworm-slim` stages, the go2rtc download and npm installs | Every `docker build` and compose build | Unknown share | Cannot be attributed per project: the buildx CLI is not on the host, and `docker builder du` is unavailable. **Do not run `docker builder prune -a`**, because it would also delete other projects' cache. See section 6. |
| X1 | Outside the server | The Hikvision NVR J13218363 (office) has test8 set as its ISUP platform server (7660/7661). The CP Plus recorder (NVR001) Auto Connect normally points at test8:7000; since 2026-12-21 07:18 UTC it points at the dev PC. | They make the recorders dial test8 | Set on the devices | — | When our platform is removed, change these device settings too. Otherwise the devices keep dialling a closed port, which does no harm but leaves noise in ufw.log. |

**Checked and NOT present:**

- no packages installed by us; since 2026-12-17 apt only ran unattended-upgrades;
- no cron entries, systemd units or timers, users or groups;
- no logrotate, sysctl, /etc/hosts, modsecurity or fail2ban changes;
- no changes to /etc/docker/daemon.json (dated 2025-02-20);
- no ufw or nftables rules;
- no uploaded tarballs or `.bak` files left on disk;
- no Apache module enabled by us: proxy, proxy_http, proxy_wstunnel, rewrite, headers, auth_basic and authn_file were all enabled in 2024 or on 2026-02-24.

### 2b. Removal, in a safe order (run as root on test8, and only with the user's go-ahead)

```bash
set -euo pipefail

# 0. Backup (contains secrets: copy it off the box, then delete it there)
ts=$(date -u +%Y%m%dT%H%M%SZ); B=/root/nvr-removal-$ts
install -d -m 700 "$B"
tar czf "$B/nvr-viewer-data.tgz" -C /var/lib/docker/volumes/nvr-viewer-data/_data .
tar czf "$B/opt-dirs.tgz" -C /opt nvr-viewer isup-gateway isup-capture
tar czf "$B/apache.tgz" /etc/apache2/conf-available/nvr-viewer.conf /etc/apache2/nvr-viewer.htpasswd
docker system df > "$B/df-before.txt"
#   (from the PC)  scp -r root@test8.logimeter.com:$B ./test8-nvr-backup-$ts   then on test8: rm -rf "$B"

# 1. Stop containers
docker stop nvr-viewer isup-gateway

# 2. Remove containers (this frees host ports 7000/7660/7661/8787; Docker drops its DNAT rules)
docker rm nvr-viewer isup-gateway

# 3. Images: tagged ones, then our 31 untagged leftovers (ids checked on 2026-12-21; re-check before running)
docker rmi nvr-viewer:latest nvr-viewer:prev isup-gateway:latest isup-gateway:prev
docker rmi 66ff261efcec 9958d1e63015 81301c3614f8 33bee4281083 34195061a332 167fd0fce866 \
           ef7a1ebd5498 fa52161c6dee 6af14dcc8aa7 260d9e012fd9 6485e57d28ac 3c5d79060b90 \
           fa2398c8befe 70f32aa44cd8 8ac9c2249df5 4acfc5e1e4aa e096aa460115 7d20a169a95c \
           897aa211434e 8da139598ac9 c580a0a7a62d 8d479dda5505 13a270d41f6c 526ffe3d267d \
           d48de7fe00a8 7720ace84458 cbd4e7f462fc f7a3e05d5fe5 4623470a135a 816111b4aa00 \
           82c21348cb37
#   Re-check helper (lists only untagged images built by our Dockerfiles):
#   for i in $(docker images -qf dangling=true); do docker image inspect $i --format '{{.Id}} {{.Config.WorkingDir}} {{json .Config.Cmd}}'; done \
#     | grep -E '/app \["node","src/server.js"\]|/opt/isup/lib \["/opt/isup/isup-gateway"\]'
#   DO NOT remove node:20-bookworm-slim (pre-existing, shared). DO NOT run `docker image prune`.

# 4. Network (only after both containers are gone)
docker network rm nvr-isup

# 5. Volume and directories (after the backup in step 0 is safely copied off)
docker volume rm nvr-viewer-data
rm -rf /opt/nvr-viewer /opt/isup-gateway /opt/isup-capture

# 6. Apache: disable, configtest, then reload (re-enable if configtest fails)
a2disconf -p nvr-viewer                      # -p also purges /var/lib/apache2/conf/*_by_admin/nvr-viewer
if apache2ctl configtest; then systemctl reload apache2; else a2enconf nvr-viewer; echo "configtest failed, re-enabled"; exit 1; fi
rm -f /etc/apache2/conf-available/nvr-viewer.conf
rm -f /var/lib/apache2/conf/disabled_by_admin/nvr-viewer   # in case -p was not honoured

# 7. Firewall: nothing to remove (no ufw/nft rules were added; Docker removed its own rules in steps 2 and 4).
#    Verify instead (both should print nothing):
iptables -S | grep -E 'br-f87a1d2c28fc|172\.22\.' || true
iptables -t nat -S | grep -E 'br-f87a1d2c28fc|172\.22\.|--dport (7000|7660|7661|8787)' || true

# 8. Auth file (after Apache has been reloaded without the conf)
rm -f /etc/apache2/nvr-viewer.htpasswd
```

**Check that the removal worked:**

- `ss -ltnup | grep -E ':(7000|7660|7661|7662|8787)\b'` prints nothing.
- `curl -sI https://test8.logimeter.com/nvr/` returns 404, not 401.
- `docker ps` still lists all the other containers as Up or healthy, the same as in section 4.
- `apache2ctl -S` lists the same vhosts as before.
- `docker system df` compared with `df-before.txt` shows the space freed.

**After that, outside the server:** point the Hikvision NVR's ISUP server and the CP Plus Auto Connect server elsewhere, or turn them off.

## 3. Shared things we changed

**No existing file on test8 was edited.** Every change we made is a new file of our own:

- `/etc/apache2/conf-available/nvr-viewer.conf`, plus its a2enconf symlink and state marker;
- `/etc/apache2/nvr-viewer.htpasswd`;
- `/opt/nvr-viewer`, `/opt/isup-gateway` and `/opt/isup-capture`;
- the Docker objects in section 2.

The only files in /etc and /etc/apache2 changed since 2026-12-17 are ours, apart from /etc/mailcap and /etc/ld.so.cache, which unattended-upgrades changed. The vhost files `test8.conf` and `00_logimeter_securehost.conf` were not modified.

Some shared things are affected without being edited. None of them needs undoing:

| Shared thing | What our platform does to it | On removal |
|---|---|---|
| Apache service | It was reloaded at each Apache change. Our conf is global, so `/nvr/` exists on every name this Apache serves. | `a2disconf -p nvr-viewer` plus a reload brings back the original state exactly. There is no original line to restore. |
| Docker iptables chains (`DOCKER`, nat `DOCKER`, `POSTROUTING`) | Docker adds rules for our published ports and for the bridge subnet 172.22.0.0/16 | Docker deletes them itself when the containers and network are removed |
| Docker build cache | Holds our build layers | Leave it, or ask whoever owns the host before running any prune (section 6) |
| `/root/.docker/buildx/current` and `/root/.docker/.token_seed` | Docker CLI and Compose state written at our compose runs on 2026-12-19. The buildx folder itself dates from 2026-04-28 and is not ours. | Leave them; they are harmless CLI state shared with other users of docker |
| Apache access and error logs, `ufw.log` | Contain `/nvr/` requests (about 2,900 in the current access.log) and blocked dial-ins from recorders | They rotate out on their own; do not edit them |

## 4. NOT ours: leave alone

- **Containers:**
  - julie_lead_reporting_UAT(_prev), next2_voice_julie_uat(_prev), julie-voice-lead, julie-voice-lead-xtracker (it holds **127.0.0.1:8081**, which is not our gateway API);
  - logidealer_frontend, logidealer_admin, logidealer_worker, logidealer_backend, logidealer_admin_api, logidealer_redis, logidealer_postgres (0.0.0.0:5434), logidealer_nginx;
  - oem-live-portal (and its -prev-* copies), oem-portal-oct30-test, oem_live_uat_xtrack, oem-live-uat, ford-dashboard-v_prod;
  - spam-dashboard and spam-dashboard-v2; nmi_dashboard_customer, nmi_dashboard_depfilter, nmi_dashboard_autv1, nmi_report_pilot;
  - jetour-bot; deployhelper-app-1, deployhelper-postgres-1 and deployhelper-postgres; lmadmin_worker, lmadmin_api, lmadmin_redis and lmadmin_console;
  - every auto-named exited container (eloquent_thompson, sad_tharp, …, thirsty_panini).
- **Images:**
  - every image not listed in 2b step 3, including `node:20-bookworm-slim`, which our Dockerfile uses as its base but which was already there;
  - the 19 untagged images that are not ours (gunicorn and older node builds from 2025–2026-12-15).
- **Volumes:** deploy_*, deployhelper_*, lmadmin_redis_data, logidealer_*, the gitlab-runner caches and the 3 anonymous volumes.
- **Networks:** bridge, host, none, deploy_logidealer_network, deploy_staff_network, deployhelper_default, lmadmin_admin_network, lmadmin_console_network and logidealer_app-network.
- **/opt:** bitdefender-security-tools, .claude, containerd, deployhelper, Ford_*, ford_*, ford-dashboard-v_prod-*, jetour*, julie-*, julie_lead_reporting_UAT, logidealer, logimeter, logimeter-admin, next2_uat_voice_db, nmi_report, Oem_*, oem_*, Spam_reporting and voice-and-lead-reporting*.
- **Apache:**
  - `00_logimeter_securehost.conf`, `test8.conf` and all other conf, site and module files;
  - the vhosts logimeter.com, test8.logimeter.com, demo.logimeter.com and *.logimeter.com;
  - the modules proxy, proxy_http, proxy_wstunnel, rewrite, headers, auth_basic and authn_file. Our conf needs them, but they were enabled before us and other sites use them.
- **Host services:**
  - sshd 22, postfix 25, apache 80/443;
  - postgres 5432, gunicorn 5000, rabbitmq 5672/25672/4369;
  - nrpe 5666, munin-node 4949, bitdefender bdsecd 8887, ntpd, systemd-resolved.
- **Firewall and scheduling:** every ufw rule (the allow-lists for 22, 80 and 443, plus source IPs and 5432 ranges), every cron file (certbot, debsecan, julie-etl-*, oem-etl, test8, test8_db, …) and root's crontab (43 lines, none ours).

## 5. Change log (append on every deploy to test8)

Before each deploy, add a row that says what will change. Afterwards, update it with what actually changed and its removal step. If a deploy adds a new kind of item (a new port, file, image tag, Apache directive or firewall rule), also add it to the table in section 2a and to the removal script in 2b.

| Date (UTC) | Deploy / who | What changed on test8 | Removal step |
|---|---|---|---|
| 2026-12-18 → 2026-12-19 | Initial deploys, reconstructed from server timestamps | Every item in section 2a was created: C1, C2, I1–I5, N1, V1, D1–D3, A1–A4, P1 and F1 | Section 2b |
| | | | |

Changes already expected at the next deploys, to be recorded when they happen:

- The isup-gateway compose file now publishes **7662/tcp** for recording playback. It is not on the server yet, and it will add a host port plus a Docker DNAT rule that are removed with the container.
- CP Plus sub-link video over Auto Connect runs on the existing port 7000 and needs no new port. Pointing the CP Plus Auto Connect back at test8:7000 is a device change.
- New env names in `isup.env` or as `-e` flags, for example `NVR_APP_CPPLUS_VIDEO`, `NVR_APP_CPPLUS_SUBLINK_TLS` and `NVR_APP_CPPLUS_MAX_STREAMS`.
- A `views.json` file in the volume, which appears once someone saves a view.
- Each deploy leaves one more old untagged image (add its id to 2b step 3) and a `container-before-*.log`. **Save new logs as mode 600.**

## 6. Unknowns

1. **Build cache share.** Docker's build cache holds 24 GB in 137 entries, 17.8 GB of it reclaimable. How much of that our builds left (including the `gcc:12` and `debian:bookworm-slim` stages) cannot be measured on the host, because buildx is not installed and `docker builder du` does not exist there. `docker builder prune` with no filter would also remove other projects' cache. If space matters, ask the host owner before running something like `docker builder prune --filter until=…`.
2. **Hosting-provider firewall.** The server is at Hetzner (49.12.120.86 / 2a01:4f8:…). If a firewall in the Hetzner panel opens 7000 or 7660–7662, it cannot be seen from inside the server. The recorders do reach test8 from the internet, so either there is no such firewall or it allows these ports. Check the panel when removing.
3. **Exact space freed by removing the images.** Our images share layers with each other and with the pre-existing `node:20-bookworm-slim`, so `docker system df -v` shows almost no unique size per image. Compare `docker system df` before and after (step 0 saves the before).
4. **Deploy log permissions.** 8 of the 10 deploy logs in `/opt/nvr-viewer` are mode 644, where 600 was intended. They contain go2rtc stream URLs with a per-process `token=` value (not the gateway token) and recorder IDs. They are removed with D1, but if the platform stays, `chmod 600 /opt/nvr-viewer/container-before-*.log` is advisable. That is a write to test8 and needs approval.
5. **The nvr-viewer run command is not saved on the server.** nvr-viewer was started with plain `docker run`, and no compose file or run script for it exists in /opt/nvr-viewer. The flags here were reconstructed from `docker inspect`: `--name nvr-viewer --restart unless-stopped --network nvr-isup --env-file /opt/nvr-viewer/isup.env -p 7000:7000 -p 127.0.0.1:8787:8787 -v nvr-viewer-data:/data` plus `-e` for NVR_APP_BASE_PATH and NVR_APP_ALLOWED_HOSTS. This does not affect removal.
6. **Apache logs** contain requests to /nvr/, including usernames in Basic Auth lines, if the log format records them. They are shared logs and are left to rotate out.

### 2026-12-21 11:37–11:40 UTC: everything of ours REMOVED from test8 (the user's go-ahead)
- **Backup:** `/root/nvr-removal-20261221T113717Z` was copied to `deploy-backup/test8-removal-20261221T113717Z/` on the PC (checksums matched, ACL limited to the user), then deleted from test8.
- **Removed:**
  - containers nvr-viewer and isup-gateway;
  - 4 tagged images, plus 31 untagged ones (re-checked by Dockerfile signature);
  - network nvr-isup and volume nvr-viewer-data;
  - /opt/nvr-viewer, /opt/isup-gateway and /opt/isup-capture;
  - the nvr-viewer Apache conf (a2disconf -p, configtest OK, reload) and nvr-viewer.htpasswd.
- **Checked afterwards:**
  - no listeners on 7000/7660/7661/7662/8787;
  - the other containers are unchanged and Up;
  - Apache vhosts unchanged;
  - node base images kept;
  - no iptables leftovers.
- **Note:** test8's root site (Django "logiport") was already returning 500 before the removal ("No module named django", since 2026-12-20). That's unrelated to us, and /nvr now falls through to it.
- The platform now lives on the AWS VM (see vm-footprint.md).
