# NVR Viewer — runs the web UI (localhost), the CP Plus Auto Connect listener and, for live
# video, go2rtc (MIT, github.com/AlexxIT/go2rtc) with ffmpeg. go2rtc only listens on
# 127.0.0.1 inside the container; browsers reach it through the app's /media proxy.
# Node 24 (LTS): Node 20 is end-of-life (security review MEDIUM-6).
FROM node:24-bookworm-slim

WORKDIR /app

# ffmpeg: reads the recorders' MPEG-PS video from the ISUP gateway and passes the H.265 through
# unchanged; it only transcodes to H.264 for a browser that cannot play H.265. Debian's ffmpeg
# also brings the DejaVu font the evidence-pack watermark uses.
# go2rtc is pinned and checked against the digest GitHub publishes for the release.
ARG GO2RTC_VERSION=v1.11.0
ARG GO2RTC_SHA256=1929e3f41bbb9dae76e0180a25271f019c66e291aef316e225fd044fbb51686c
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl \
 && mkdir -p /app/bin \
 && curl -fsSL -o /app/bin/go2rtc "https://github.com/AlexxIT/go2rtc/releases/download/${GO2RTC_VERSION}/go2rtc_linux_amd64" \
 && echo "${GO2RTC_SHA256}  /app/bin/go2rtc" | sha256sum -c - \
 && chmod 755 /app/bin/go2rtc \
 && apt-get purge -y curl && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*

# Runs as an unprivileged user (security review MEDIUM-5). The fixed uid matters: the data
# volume's files belong to it (see investigation/vm-footprint.md, "Pending deploy").
RUN groupadd --system --gid 10001 app \
 && useradd --system --uid 10001 --gid app --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin app \
 && mkdir -p /data && chown app:app /data && chmod 700 /data

# Install production dependencies first for better layer caching.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# App source only (see .dockerignore for what is left out). Owned by root and read-only for the
# app user: everything the app writes goes to /data (recorders, views, tours, settings backups,
# go2rtc.yaml, clips, evidence packs, previews, bookmarks); nothing writes to /app or /tmp.
COPY src ./src
COPY public ./public
COPY scripts ./scripts

# UI listens on all interfaces *inside* the container: publish it to 127.0.0.1 on the host, or
# keep it on a private network behind the proxy (deploy/nvr-platform: Caddy).
# Saved recorders persist in the mounted /data volume. XDG_CACHE_HOME: a writable place for any
# library cache (e.g. fontconfig under ffmpeg) when the root filesystem is read-only.
# UV_THREADPOOL_SIZE: password hashing takes at most half of libuv's pool (src/identity/passwords.js),
# so a sign-in flood leaves the rest for file, DNS and zlib work.
ENV NODE_ENV=production \
    UV_THREADPOOL_SIZE=12 \
    NVR_APP_HOST=0.0.0.0 \
    NVR_APP_PORT=8787 \
    NVR_APP_AUTOCONNECT_PORT=7000 \
    NVR_APP_DATA=/data \
    XDG_CACHE_HOME=/tmp/.cache

VOLUME ["/data"]
EXPOSE 8787 7000

USER app

CMD ["node", "src/server.js"]
