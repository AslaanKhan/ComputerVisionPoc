// Gateway settings, all from the environment so no secret lives in the image.
#pragma once
#include <cstdlib>
#include <string>

struct Config {
    std::string isupKey;      // optional shared key, for recorders without their own key from NVR Viewer
    std::string publicIp;     // address devices dial for the access server and video
    int cmsPort = 7660;       // device registration (TCP+UDP)
    int smsPort = 7661;       // device video uploads (TCP)
    int playbackPort = 7662;  // device uploads of recordings being played back (TCP)
    int httpPort = 8081;      // internal API for NVR Viewer; never publish it
    std::string token;        // bearer token the API requires
    std::string devices;      // ids that may use the shared key (empty = any); own keys are always allowed
    // Live events (ISUP alarm server). Off unless ISUP_ALARM_ENABLE=1.
    bool alarmEnabled = false;
    int alarmPort = 7663;     // devices report alarms here (TCP for mqtt/tcp, UDP for tcp/udp)
    std::string alarmMode;    // "mqtt" (default), "tcp" (TCP and UDP) or "udp"
    int eventsBuffer = 1000;  // events kept in memory for GET /events
    // Two-way talk. Off unless ISUP_TALK_ENABLE=1, and then only for ISUP_TALK_DEVICES.
    bool talkEnabled = false;
    int talkPort = 7664;      // devices link their voice connection here (TCP)
    int wsPort = 8082;        // internal WebSocket API for talk; never publish it
    std::string talkDevices;  // comma-separated device IDs allowed to talk; empty = none
};

inline std::string envOr(const char* name, const std::string& fallback) {
    const char* v = std::getenv(name);
    return (v && *v) ? std::string(v) : fallback;
}

inline int envInt(const char* name, int fallback) {
    const char* v = std::getenv(name);
    if (!v || !*v) return fallback;
    int n = std::atoi(v);
    return (n > 0 && n < 65536) ? n : fallback;
}

inline bool envFlag(const char* name) {
    std::string v = envOr(name, "0");
    return v == "1" || v == "true" || v == "yes" || v == "on";
}

// True when `id` is one of the comma-separated entries of `list`.
inline bool listHas(const std::string& list, const std::string& id) {
    if (id.empty()) return false;
    size_t start = 0;
    while (start <= list.size()) {
        size_t end = list.find(',', start);
        if (end == std::string::npos) end = list.size();
        if (list.compare(start, end - start, id) == 0) return true;
        start = end + 1;
    }
    return false;
}

inline Config loadConfig() {
    Config c;
    c.isupKey = envOr("ISUP_KEY", "");
    c.publicIp = envOr("ISUP_PUBLIC_IP", "");
    c.cmsPort = envInt("ISUP_CMS_PORT", 7660);
    c.smsPort = envInt("ISUP_SMS_PORT", 7661);
    c.playbackPort = envInt("ISUP_PLAYBACK_PORT", 7662);
    c.httpPort = envInt("GATEWAY_HTTP_PORT", 8081);
    c.token = envOr("GATEWAY_TOKEN", "");
    c.devices = envOr("ISUP_DEVICES", "");
    c.alarmEnabled = envFlag("ISUP_ALARM_ENABLE");
    c.alarmPort = envInt("ISUP_ALARM_PORT", 7663);
    c.alarmMode = envOr("ISUP_ALARM_MODE", "mqtt");
    c.eventsBuffer = envInt("ISUP_EVENTS_BUFFER", 1000);
    c.talkEnabled = envFlag("ISUP_TALK_ENABLE");
    c.talkPort = envInt("ISUP_TALK_PORT", 7664);
    c.wsPort = envInt("GATEWAY_WS_PORT", 8082);
    c.talkDevices = envOr("ISUP_TALK_DEVICES", "");
    return c;
}
