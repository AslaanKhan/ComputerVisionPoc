# NVR VM (AWS EC2, 3.110.37.141): what our NVR platform has put on the server

This file lists everything our NVR platform has added to the VM, so it can be run, updated, backed up and removed cleanly. **Update the change log (section 8) before and after every change on the VM.** The VM is dedicated to the NVR platform; unlike test8, nothing else runs on it.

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
| D3 | Directory | `/opt/nvr-platform/seed/` | Seed copies used once to fill the data volume | Shredded after seeding (change log). |
| C1 | Container | `nvr-viewer` | Web app, go2rtc + ffmpeg, CP Plus Auto Connect listener | Image `nvr-viewer:latest`. Publishes **only 7000/tcp**; the web port 8787 is reachable only on the `nvr-platform` network (Caddy). Env: test8's `isup.env` plus NVR_APP_BASE_PATH=/nvr, NVR_APP_ALLOWED_HOSTS=${DOMAIN}, NVR_APP_CPPLUS_VIDEO=1, NVR_APP_CPPLUS_SUBLINK_TLS=1, NVR_APP_CLIPS_MAX_GB=10, NVR_APP_RPC_CONSOLE=0; NVR_APP_PHONE_LINKS unset. mem 2 GB, pids 512, no-new-privileges, healthcheck on /nvr/api/status. |
| C2 | Container | `isup-gateway` | Hikvision ISUP 5.0 gateway | Image `isup-gateway:latest`. Publishes 7660/tcp, 7660/udp, 7661/tcp, 7662/tcp. API 8081 only on the private network. ISUP_PUBLIC_IP = `${PUBLIC_ADDRESS}`. Read-only root, cap_drop ALL, no-new-privileges, tmpfs /tmp, mem 3 GB, pids 512, TCP healthcheck on 8081. |
| C3 | Container | `nvr-caddy` | Reverse proxy, TLS, Basic Auth | Image `caddy:2-alpine` (v2.11.9). Publishes 80/tcp and 443/tcp. cap_drop ALL + NET_BIND_SERVICE, mem 256 MB. |
| I1 | Image | `nvr-viewer:latest` = `nvr-viewer:vm-20261221` | App | Built on the dev PC for linux/amd64 after `npm test` 900/900, shipped with `docker save | xz | ssh … docker load`. Contains only src/, public/, scripts/ (no tools/lab). |
| I2 | Image | `isup-gateway:latest` | Gateway | The PC's `isup-gateway:playback-local` (built 2026-12-21 07:17 UTC, after the last source change at 07:17:26 UTC; includes playback). **Contains Hikvision SDK binaries: never push it to a registry.** |
| I3 | Image | `caddy:2-alpine` | Proxy | Pulled from Docker Hub. |
| V1 | Volume | `nvr-viewer-data` → /data | nvrs.json (recorder logins, ISUP keys, CP Plus TLS pin), go2rtc.yaml, views.json, clips/ | Seeded from test8's nvrs.json and go2rtc.yaml (test8 had no views.json). **Secret content.** |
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

**Update the app (nvr-viewer)** — from the dev PC, after `npm test` passes:

```bash
# on the PC, in nvr-viewer/
docker build --platform linux/amd64 -t nvr-viewer:vm-<YYYYMMDD> .
docker save --platform linux/amd64 nvr-viewer:vm-<YYYYMMDD> | xz -T0 -6 | \
  ssh -i ~/.ssh/poc.pem ubuntu@3.110.37.141 'unxz | sudo docker load'
# on the VM
OLD=$(sudo docker image inspect nvr-viewer:latest --format '{{.Id}}')
sudo docker tag nvr-viewer:vm-<YYYYMMDD> nvr-viewer:latest
cd /opt/nvr-platform && sudo docker compose up -d nvr-viewer
# once it is healthy, remove the superseded image (keeps the disk small); no prune -a needed:
sudo docker rmi nvr-viewer:vm-<previous> 2>/dev/null; sudo docker rmi "$OLD" 2>/dev/null || true
sudo docker image ls; sudo docker builder prune -f    # the VM never builds, so the cache stays empty
```

Rollback: keep the previous tag until the new one is checked, then `docker tag nvr-viewer:vm-<previous> nvr-viewer:latest && docker compose up -d nvr-viewer`.

**Update the gateway:** the same with `isup-gateway` (build on the PC with `docker build -t isup-gateway:<tag> .` in isup-gateway/). Never push it to any registry.

**Update Caddy:** `sudo docker compose pull caddy && sudo docker compose up -d caddy && sudo docker image prune -f` (the VM has only our images, so a dangling-image prune is safe here, unlike test8).

The upload from the dev PC is slow (about 0.3–0.6 MB/s): the nvr-viewer image is about 250 MB compressed, the gateway about 200 MB.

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
sudo docker compose down --volumes --rmi all     # containers, network nvr-platform, volumes V1–V3, images I1–I3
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

__STATE__
