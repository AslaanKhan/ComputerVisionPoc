#include "registry.h"
#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include "HCISUPPublic.h"
#include "HCISUPCMS.h"
#include "alarm.h"
#include "live.h"
#include "log_safe.h"
#include "playback.h"
#include "talk.h"

void Registry::online(const std::string& id, long userId, const std::string& ip, const std::string& serial) {
    std::lock_guard<std::mutex> lock(mu_);
    byId_[id] = DeviceEntry{id, userId, ip, (long long)time(nullptr), serial};
}

void Registry::offline(long userId) {
    std::lock_guard<std::mutex> lock(mu_);
    for (auto it = byId_.begin(); it != byId_.end(); ++it) {
        if (it->second.userId == userId) { byId_.erase(it); return; }
    }
}

long Registry::userIdOf(const std::string& id) const {
    std::lock_guard<std::mutex> lock(mu_);
    auto it = byId_.find(id);
    return it == byId_.end() ? -1 : it->second.userId;
}

std::string Registry::idOfSerial(const std::string& serial) const {
    if (serial.empty()) return "";
    std::lock_guard<std::mutex> lock(mu_);
    for (const auto& kv : byId_) if (kv.second.serial == serial) return kv.first;
    return "";
}

std::vector<DeviceEntry> Registry::list() const {
    std::lock_guard<std::mutex> lock(mu_);
    std::vector<DeviceEntry> out;
    for (const auto& kv : byId_) out.push_back(kv.second);
    return out;
}

void KeyStore::replace(std::map<std::string, std::string> keys) {
    std::lock_guard<std::mutex> lock(mu_);
    keys_ = std::move(keys);
}

bool KeyStore::find(const std::string& id, std::string& key) const {
    std::lock_guard<std::mutex> lock(mu_);
    auto it = keys_.find(id);
    if (it == keys_.end()) return false;
    key = it->second;
    return true;
}

size_t KeyStore::size() const {
    std::lock_guard<std::mutex> lock(mu_);
    return keys_.size();
}

namespace {

struct CmsContext {
    Config cfg;
    Registry* registry;
    const KeyStore* keys;
};
CmsContext* g_ctx = nullptr;

// Copies a fixed-size, maybe unterminated byte field into a string.
// The SDK's key buffer is 32 bytes; Hikvision keys are at most 32 characters.
const size_t MAX_KEY_LEN = 32;

std::string fieldString(const BYTE* p, size_t max) {
    size_t n = strnlen((const char*)p, max);
    return std::string((const char*)p, n);
}

// Allowed when no list is configured, or the id is on it.
bool allowedDevice(const std::string& id) {
    return g_ctx->cfg.devices.empty() || listHas(g_ctx->cfg.devices, id);
}

// The key a device must prove it knows: its own (from NVR Viewer), else the shared ISUP_KEY
// for a device allowed by ISUP_DEVICES. False when neither applies: the device is refused.
bool keyFor(const std::string& id, std::string& key, bool& own) {
    own = g_ctx->keys->find(id, key);
    if (own) return true;
    if (g_ctx->cfg.isupKey.empty() || !allowedDevice(id)) return false;
    key = g_ctx->cfg.isupKey;
    return true;
}

// Only ISUP 5.0 proves the device knows the key; older EHome versions carry none.
bool isVersion5(const BYTE* v) {
    return v[0] == '5' || v[0] == 5;
}

// Anyone on the internet can trigger the lines written before a device has proved its key,
// with any ID: they go through this limiter (once a minute per kind and ID, and a cap over all).
LogLimiter g_preAuthLog;

void logPreAuth(const char* kind, const std::string& id, const std::string& line) {
    unsigned long suppressed = 0;
    if (!g_preAuthLog.allow(std::string(kind) + '\n' + id, logClockS(), suppressed)) return;
    printf("%s%s\n", line.c_str(), suppressedNote(suppressed).c_str());
}

std::string protocolText(const BYTE* v) {
    char buf[8];
    snprintf(buf, sizeof(buf), "%02x%02x%02x", v[0], v[1], v[2]);
    return buf;
}

void onSessionKey(void* out) {
    auto* info = (NET_EHOME_DEV_REG_INFO_V12*)out;
    NET_EHOME_DEV_SESSIONKEY key;
    memset(&key, 0, sizeof(key));
    memcpy(key.sDeviceID, info->struRegInfo.byDeviceID, MAX_DEVICE_ID_LEN);
    memcpy(key.sSessionKey, info->struRegInfo.bySessionKey, MAX_MASTER_KEY_LEN);
    NET_ECMS_SetDeviceSessionKey(&key);
    alarmSetSessionKey(&key);  // ISUP 5.0 alarms are sealed with the same session key
}

void onDasRequest(void* in) {
    const Config& c = g_ctx->cfg;
    // The device asks where the access server is; point it back at this gateway.
    snprintf((char*)in, 1024,
             "{\"Type\":\"DAS\",\"DasInfo\":{\"Address\":\"%s\",\"Domain\":\"%s\","
             "\"ServerID\":\"das_%s_%d\",\"Port\":%d,\"UdpPort\":%d}}",
             c.publicIp.c_str(), c.publicIp.c_str(), c.publicIp.c_str(), c.cmsPort, c.cmsPort, c.cmsPort);
}

BOOL onOnline(LONG userId, void* out, void* in) {
    auto* info = (NET_EHOME_DEV_REG_INFO*)out;
    if (!info) return FALSE;
    std::string id = fieldString(info->byDeviceID, MAX_DEVICE_ID_LEN);
    const BYTE* v = info->byDevProtocolVersion;
    std::string key;
    bool own = false;
    bool known = keyFor(id, key, own);
    if (!isVersion5(v) || !known) {
        logPreAuth("refused", id, "registration refused: " + logSafe(id) + " (protocol " + protocolText(v) + ", " +
                                      (known ? "not ISUP 5.0" : "no ISUP key for this device") + ")");
        return FALSE;
    }
    std::string ip(info->struDevAdd.szIP);
    g_ctx->registry->online(id, userId, ip, fieldString(info->sDeviceSerial, NET_EHOME_SERIAL_LEN));
    printf("device online: %s (userId %ld) from %s, protocol %s\n", logSafe(id).c_str(), (long)userId,
           logSafe(ip, LOG_ADDRESS_CHARS).c_str(), protocolText(v).c_str());
    auto* srv = (NET_EHOME_SERVER_INFO*)in;
    if (srv) {
        srv->dwKeepAliveSec = 15;
        srv->dwTimeOutCount = 6;
        // Tell the recorder where to report events (only when the alarm server is on).
        if (g_ctx->cfg.alarmEnabled) fillAlarmServer(srv, g_ctx->cfg);
    }
    return TRUE;
}

// Hands the key to the SDK. The SDK gives the in-buffer's size in inLen; the size is not
// documented, so a key that does not fit with its terminating NUL is refused, not cut short.
// inLen 0 (size not given): up to MAX_KEY_LEN bytes, as the SDK demos do.
static bool giveKey(void* in, DWORD inLen, const std::string& key) {
    static bool sizeLogged = false;
    if (!sizeLogged) { printf("ISUP key buffer: %lu bytes\n", (unsigned long)inLen); sizeLogged = true; }
    if (!in) return false;
    if (inLen > 0 && key.size() >= inLen) return false;
    size_t room = inLen > 0 ? inLen : MAX_KEY_LEN;
    memset(in, 0, room);
    memcpy(in, key.data(), std::min(key.size(), MAX_KEY_LEN));
    return true;
}

BOOL CALLBACK onRegister(LONG userId, DWORD type, void* out, DWORD, void* in, DWORD inLen, void*) {
    switch (type) {
        case ENUM_DEV_AUTH: {
            auto* reg = (NET_EHOME_DEV_REG_INFO_V12*)out;
            std::string id = reg ? fieldString(reg->struRegInfo.byDeviceID, MAX_DEVICE_ID_LEN) : "";
            std::string key;
            bool own = false;
            if (!keyFor(id, key, own)) {
                logPreAuth("refused", id, "registration refused: " + logSafe(id) + " has no ISUP key (add it in NVR Viewer)");
                return FALSE;
            }
            logPreAuth("checked", id, "registration: " + logSafe(id) + " checked against " +
                                      (own ? "its own key" : "the shared ISUP_KEY"));
            // The key is only ever handed to the SDK, never logged.
            if (!giveKey(in, inLen, key)) {
                logPreAuth("refused", id, "registration refused: " + logSafe(id) +
                                          " has a key longer than this SDK accepts; use a shorter key");
                return FALSE;
            }
            break;
        }
        case ENUM_DEV_SESSIONKEY: onSessionKey(out); break;
        case ENUM_DEV_DAS_REQ: onDasRequest(in); break;
        case ENUM_DEV_ON: return onOnline(userId, out, in);
        case ENUM_DEV_OFF:
            printf("device offline: userId %ld\n", (long)userId);
            g_ctx->registry->offline(userId);
            closeDeviceSessions(userId);
            closeDevicePlaybacks(userId);
            closeDeviceTalks(userId);
            break;
        case ENUM_DEV_DAS_EHOMEKEY_ERROR:
            logPreAuth("wrong key", "", "device rejected: wrong ISUP key");
            break;
        default: break;
    }
    return TRUE;
}

}  // namespace

long startCms(const Config& cfg, Registry* registry, const KeyStore* keys) {
    g_ctx = new CmsContext{cfg, registry, keys};
    if (!NET_ECMS_Init()) return -1;
    if (std::getenv("ISUP_SDK_LOG")) NET_ECMS_SetLogToFile(3, (char*)"/tmp/sdklog/", false);
    NET_EHOME_CMS_LISTEN_PARAM p;
    memset(&p, 0, sizeof(p));
    strcpy(p.struAddress.szIP, "0.0.0.0");
    p.struAddress.wPort = (WORD)cfg.cmsPort;
    p.fnCB = onRegister;
    LONG h = NET_ECMS_StartListen(&p);
    if (h < 0) printf("CMS listen failed, error %u\n", NET_ECMS_GetLastError());
    return h;
}

void stopCms(long handle) {
    if (handle >= 0) NET_ECMS_StopListen(handle);
    NET_ECMS_Fini();
}
