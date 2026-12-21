# NVR Viewer — runs the web UI (localhost), the CP Plus Auto Connect listener and, for live
# video, go2rtc (MIT, github.com/AlexxIT/go2rtc) with ffmpeg. go2rtc only listens on
# 127.0.0.1 inside the container; browsers reach it through the app's /media proxy.
FROM node:20-bookworm-slim

WORKDIR /app

# ffmpeg: reads the recorders' MPEG-PS video from the ISUP gateway and passes the H.265 through
# unchanged; it only transcodes to H.264 for a browser that cannot play H.265.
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

# Install production dependencies first for better layer caching.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# App source only (see .dockerignore for what is left out).
COPY src ./src
COPY public ./public
COPY scripts ./scripts

# UI listens on all interfaces *inside* the container; publish it to 127.0.0.1 on the host.
# Saved recorders persist in the mounted /data volume.
ENV NODE_ENV=production \
    NVR_APP_HOST=0.0.0.0 \
    NVR_APP_PORT=8787 \
    NVR_APP_AUTOCONNECT_PORT=7000 \
    NVR_APP_DATA=/data

VOLUME ["/data"]
EXPOSE 8787 7000

CMD ["node", "src/server.js"]
