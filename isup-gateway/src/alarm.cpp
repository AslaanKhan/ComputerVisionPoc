#include "alarm.h"
#include <atomic>
#include <cstddef>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <set>
#include "HCISUPAlarm.h"
#include "log_safe.h"

namespace {

const size_t MAX_ALARM_BYTES = 256 * 1024;  // ISAPI alarm text; pictures are never read
const int LOG_FIRST_EVENTS = 50;
const int LOG_EVERY_EVENTS = 100;
const BYTE PROTOCOL_TCP = 0, PROTOCOL_UDP = 1, PROTOCOL_MQTT = 2;

EventRing* g_ring = nullptr;
SerialLookup g_lookup;
long g_tcpListen = -1, g_udpListen = -1;
bool g_inited = false;
std::atomic<int> g_logged{0};
std::mutex g_ignoredMu;
std::set<unsigned> g_ignoredTypes;

std::string fieldString(const void* p, size_t max) {
    return std::string((const char*)p, strnlen((const char*)p, max));
}

RawAlarm rawFrom(const NET_EHOME_ALARM_INFO& a) {
    RawAlarm r;
    r.deviceId = fieldString(a.szDeviceID, MAX_DEVICE_ID_LEN);
    r.time = fieldString(a.szAlarmTime, MAX_TIME_LEN);
    r.type = a.dwAlarmType;
    r.action = a.dwAlarmAction;
    r.videoChannel = a.dwVideoChannel;
    r.alarmInChannel = a.dwAlarmInChannel;
    r.diskNumber = a.dwDiskNumber;
    r.remark = fieldString(a.byRemark, MAX_REMARK_LEN);
    r.retransmitted = a.byRetransFlag == 1;
    r.tzHours = a.byTimeDiffH;
    r.tzMinutes = a.byTimeDiffM;
    memcpy(r.status, &a.uStatusUnion, sizeof(r.status));
    return r;
}

bool parseIsapiAlarm(const NET_EHOME_ALARM_MSG& msg, GatewayEvent& e) {
    const char* data = nullptr;
    size_t len = 0;
    bool json = false;
    if (msg.pAlarmInfo) {
        auto* info = (const NET_EHOME_ALARM_ISAPI_INFO*)msg.pAlarmInfo;
        data = info->pAlarmData;
        len = info->dwAlarmDataLen;
        json = info->byDataType == 2;
    }
    if ((!data || !len) && msg.pXmlBuf) {
        data = (const char*)msg.pXmlBuf;
        len = msg.dwXmlBufLen;
        json = len > 0 && data[0] == '{';
    }
    if (!data || !len) return false;
    std::string text(data, len < MAX_ALARM_BYTES ? len : MAX_ALARM_BYTES);
    return json ? eventFromIsapiJson(text, e) : eventFromIsapiXml(text, e);
}

void noteIgnored(unsigned type) {
    std::lock_guard<std::mutex> lock(g_ignoredMu);
    if (g_ignoredTypes.insert(type).second) printf("alarm: type %u is not turned into events (logged once)\n", type);
}

void logEvent(const GatewayEvent& e) {
    int n = ++g_logged;
    if (n > LOG_FIRST_EVENTS && n % LOG_EVERY_EVENTS != 0) return;
    // Every field here comes from the recorder's alarm (any bytes): cleaned and cut short.
    printf("event #%d: %s %s %s channel %d (%s)\n", n, e.deviceId.empty() ? "?" : logSafe(e.deviceId).c_str(),
           logSafe(e.type).c_str(), logSafe(e.state).c_str(), e.channel, logSafe(e.rawType).c_str());
}

BOOL CALLBACK onAlarm(LONG, NET_EHOME_ALARM_MSG* msg, void*) {
    if (!msg || !g_ring) return TRUE;
    GatewayEvent e;
    bool ok = false;
    // The length is checked up to the status union (the reserved tail may be left out).
    if (msg->dwAlarmType == EHOME_ALARM && msg->pAlarmInfo &&
        (msg->dwAlarmInfoLen == 0 || msg->dwAlarmInfoLen >= offsetof(NET_EHOME_ALARM_INFO, byRes2))) {
        ok = eventFromRawAlarm(rawFrom(*(const NET_EHOME_ALARM_INFO*)msg->pAlarmInfo), e);
    } else if (msg->dwAlarmType == EHOME_ISAPI_ALARM) {
        ok = parseIsapiAlarm(*msg, e);
    }
    if (!ok) {
        noteIgnored(msg->dwAlarmType);
        return TRUE;
    }
    e.serial = fieldString(msg->sSerialNumber, NET_EHOME_SERIAL_LEN);
    if (e.deviceId.empty() && !e.serial.empty() && g_lookup) e.deviceId = g_lookup(e.serial);
    g_ring->push(e);
    logEvent(e);
    return TRUE;
}

long listenOn(int port, BYTE protocol) {
    NET_EHOME_ALARM_LISTEN_PARAM p;
    memset(&p, 0, sizeof(p));
    strcpy(p.struAddress.szIP, "0.0.0.0");
    p.struAddress.wPort = (WORD)port;
    p.fnMsgCb = onAlarm;
    p.byProtocolType = protocol;
    LONG h = NET_EALARM_StartListen(&p);
    if (h < 0) printf("alarm listen (protocol %u, port %d) failed, error %u\n", protocol, port, NET_EALARM_GetLastError());
    return h;
}

}  // namespace

int alarmServerType(const std::string& mode) {
    if (mode == "udp") return 0;
    if (mode == "tcp") return 1;
    return 2;  // mqtt, the default
}

bool startAlarm(const Config& cfg, EventRing* ring, SerialLookup lookup) {
    g_ring = ring;
    g_lookup = std::move(lookup);
    if (!NET_EALARM_Init()) {
        printf("alarm SDK init failed, error %u\n", NET_EALARM_GetLastError());
        return false;
    }
    g_inited = true;
    if (std::getenv("ISUP_SDK_LOG")) NET_EALARM_SetLogToFile(3, "/tmp/sdklog/", false);
    int type = alarmServerType(cfg.alarmMode);
    if (type == 2) g_tcpListen = listenOn(cfg.alarmPort, PROTOCOL_MQTT);
    if (type == 1) g_tcpListen = listenOn(cfg.alarmPort, PROTOCOL_TCP);
    if (type <= 1) g_udpListen = listenOn(cfg.alarmPort, PROTOCOL_UDP);
    bool ok = (type == 0 || g_tcpListen >= 0) && (type == 2 || g_udpListen >= 0);
    if (!ok) stopAlarm();
    return ok;
}

void stopAlarm() {
    if (g_tcpListen >= 0) NET_EALARM_StopListen(g_tcpListen);
    if (g_udpListen >= 0) NET_EALARM_StopListen(g_udpListen);
    g_tcpListen = g_udpListen = -1;
    if (g_inited) NET_EALARM_Fini();
    g_inited = false;
}

void alarmSetSessionKey(NET_EHOME_DEV_SESSIONKEY* key) {
    if (g_inited) NET_EALARM_SetDeviceSessionKey(key);
}

void fillAlarmServer(NET_EHOME_SERVER_INFO* srv, const Config& cfg) {
    int type = alarmServerType(cfg.alarmMode);
    memset(&srv->struTCPAlarmSever, 0, sizeof(srv->struTCPAlarmSever));
    memset(&srv->struUDPAlarmSever, 0, sizeof(srv->struUDPAlarmSever));
    strncpy(srv->struTCPAlarmSever.szIP, cfg.publicIp.c_str(), sizeof(srv->struTCPAlarmSever.szIP) - 1);
    strncpy(srv->struUDPAlarmSever.szIP, cfg.publicIp.c_str(), sizeof(srv->struUDPAlarmSever.szIP) - 1);
    srv->struTCPAlarmSever.wPort = (WORD)cfg.alarmPort;
    srv->struUDPAlarmSever.wPort = (WORD)cfg.alarmPort;
    srv->dwAlarmServerType = (DWORD)type;
}
