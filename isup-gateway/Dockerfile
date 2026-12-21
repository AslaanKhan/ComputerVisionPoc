# ISUP gateway. Builds the C++ front-door against Hikvision's ISUP SDK (see sdk/PROVENANCE.txt;
# the SDK is NOT part of NVR Viewer and is only ever run inside this confined container).
FROM gcc:12 AS build
WORKDIR /src
COPY sdk/include /opt/isup/include
COPY sdk/lib /opt/isup/lib
COPY third_party ./third_party
COPY src ./src
RUN g++ -O2 -std=c++17 -Wall -pthread src/main.cpp src/registry.cpp src/live.cpp src/playback.cpp src/snapshot.cpp \
      src/isapi.cpp src/events.cpp src/events_api.cpp src/alarm.cpp src/g711.cpp src/ws.cpp src/talk_core.cpp src/talk.cpp \
      -I third_party -I /opt/isup/include/hikvision \
      -L /opt/isup/lib -lHCISUPCMS -lHCISUPStream -lHCISUPAlarm \
      -Wl,-rpath,/opt/isup/lib -Wl,--allow-shlib-undefined \
      -static-libstdc++ -static-libgcc -o /src/isup-gateway

FROM debian:bookworm-slim
# ffmpeg turns keyframes into snapshot JPEGs (the device cannot send pictures over ISUP).
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
COPY --from=build /opt/isup/lib /opt/isup/lib
COPY --from=build /src/isup-gateway /opt/isup/isup-gateway
# The SDK looks for the OpenSSL 1.0 names; point them at the bundled copies.
RUN ln -sf /opt/isup/lib/libcrypto.so.1.0.0 /opt/isup/lib/libcrypto.so.10 \
 && ln -sf /opt/isup/lib/libssl.so.1.0.0 /opt/isup/lib/libssl.so.10 \
 && useradd --system --no-create-home isup
ENV LD_LIBRARY_PATH=/opt/isup/lib:/opt/isup/lib/HCAapSDKCom
USER isup
# The SDK loads ./HCAapSDKCom/*.so relative to the working directory.
WORKDIR /opt/isup/lib
# 7663 (alarms) and 7664 (talk) are used only when ISUP_ALARM_ENABLE / ISUP_TALK_ENABLE are set.
EXPOSE 7660/tcp 7660/udp 7661/tcp 7662/tcp 7663/tcp 7663/udp 7664/tcp
CMD ["/opt/isup/isup-gateway"]
