// SDK structs the events and talk code rely on (64-bit Linux, OS_POSIX64), and the alarm
// server fields written into the registration reply. Built against the SDK headers; it calls
// no SDK function, so no recorder or listener is involved.
#include <cstddef>
#include <cstring>
#include "check.h"
#include "HCISUPPublic.h"
#include "HCISUPCMS.h"
#include "HCISUPStream.h"
#include "HCISUPAlarm.h"
#include "alarm.h"

int main() {
    static_assert(sizeof(void*) == 8, "64-bit build expected");
    // fillAlarmServer writes the same fields into either reply struct the SDK may hand over.
    CHECK(offsetof(NET_EHOME_SERVER_INFO, dwKeepAliveSec) == offsetof(NET_EHOME_SERVER_INFO_V50, dwKeepAliveSec));
    CHECK(offsetof(NET_EHOME_SERVER_INFO, struTCPAlarmSever) == offsetof(NET_EHOME_SERVER_INFO_V50, struTCPAlarmSever));
    CHECK(offsetof(NET_EHOME_SERVER_INFO, struUDPAlarmSever) == offsetof(NET_EHOME_SERVER_INFO_V50, struUDPAlarmSever));
    CHECK(offsetof(NET_EHOME_SERVER_INFO, dwAlarmServerType) == offsetof(NET_EHOME_SERVER_INFO_V50, dwAlarmServerType));
    CHECK(offsetof(NET_EHOME_SERVER_INFO, dwAlarmServerType) + sizeof(DWORD) <= sizeof(NET_EHOME_SERVER_INFO));

    Config cfg;
    cfg.publicIp = "203.0.113.10";
    cfg.alarmPort = 7663;
    cfg.alarmMode = "mqtt";
    NET_EHOME_SERVER_INFO_V50 v50;
    memset(&v50, 0xab, sizeof(v50));
    fillAlarmServer((NET_EHOME_SERVER_INFO*)&v50, cfg);
    CHECK(strcmp(v50.struTCPAlarmSever.szIP, "203.0.113.10") == 0 && v50.struTCPAlarmSever.wPort == 7663);
    CHECK(strcmp(v50.struUDPAlarmSever.szIP, "203.0.113.10") == 0 && v50.struUDPAlarmSever.wPort == 7663);
    CHECK(v50.dwAlarmServerType == 2);
    CHECK(v50.struNTPSever.wPort == 0xabab);  // fields after the alarm type are left alone
    CHECK(alarmServerType("tcp") == 1 && alarmServerType("udp") == 0 && alarmServerType("mqtt") == 2);

    // The status union is copied as 12 raw bytes and decoded by hand in events.cpp.
    CHECK(sizeof(NET_EHOME_ALARM_STATUS_UNION) == 12);
    CHECK(offsetof(NET_EHOME_HD_STATUS_CHANGED, wHDNo) == 4 && offsetof(NET_EHOME_HD_STATUS_CHANGED, byHDStatus) == 6);
    CHECK(offsetof(NET_EHOME_DEV_TIMING_STATUS, byCPUUsage) == 8 && offsetof(NET_EHOME_DEV_TIMING_STATUS, byBackPanelTemp) == 10);
    CHECK(offsetof(NET_EHOME_CHAN_TIMING_STATUS_SINGLE, wChanNO) == 4 && offsetof(NET_EHOME_CHAN_TIMING_STATUS_SINGLE, byLinkNum) == 6);
    CHECK(offsetof(NET_EHOME_CHAN_STATUS_CHANGED, byChanStatus) == 2);
    CHECK(offsetof(NET_EHOME_HD_TIMING_STATUS_SINGLE, wHDNo) == 4);

    // Voice link callback: pointers sit after the 64-byte token, 8-aligned.
    CHECK(offsetof(NET_EHOME_VOICETALK_NEWLINK_CB_INFO, lSessionID) == 276);
    CHECK(offsetof(NET_EHOME_VOICETALK_NEWLINK_CB_INFO, fnVoiceTalkDataCB) == 344);
    CHECK(offsetof(NET_EHOME_VOICETALK_NEWLINK_CB_INFO, pUserData) == 352);
    CHECK(offsetof(NET_EHOME_ALARM_LISTEN_PARAM, byProtocolType) == 152);  // 132-byte address, then two pointers
    return finish("sdk_layout_test");
}
