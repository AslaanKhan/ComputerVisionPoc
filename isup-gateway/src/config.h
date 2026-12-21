// Gateway settings, all from the environment so no secret lives in the image.
#pragma once
#include <cstdlib>
#include <string>

struct Config {
    std::string isupKey;      // optional shared key, for recorders without their own key from NVR Viewer
    std::string publicIp;     // address devices dial for the access server and video
    int cmsPort;              // device registration (TCP+UDP)
    int smsPort;              // device video uploads (TCP)
    int playbackPort;         // device uploads of recordings being played back (TCP)
    int httpPort;             // internal API for NVR Viewer; never publish it
    std::string token;        // bearer token the API requires
    std::string devices;      // ids that may use the shared key (empty = any); own keys are always allowed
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

inline Config loadConfig() {
    return Config{
        envOr("ISUP_KEY", ""),
        envOr("ISUP_PUBLIC_IP", ""),
        envInt("ISUP_CMS_PORT", 7660),
        envInt("ISUP_SMS_PORT", 7661),
        envInt("ISUP_PLAYBACK_PORT", 7662),
        envInt("GATEWAY_HTTP_PORT", 8081),
        envOr("GATEWAY_TOKEN", ""),
        envOr("ISUP_DEVICES", ""),
    };
}
