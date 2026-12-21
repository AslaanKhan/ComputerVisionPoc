// ISUP alarm server: recorders report events (motion, video loss, disk, ...) to this listener,
// which turns them into GatewayEvents. The registration reply tells each recorder where it is.
#pragma once
#include <functional>
#include <string>
#include "HCISUPPublic.h"
#include "HCISUPCMS.h"
#include "config.h"
#include "events.h"

// Maps a recorder serial (sent with each alarm) to its device ID; "" when not known.
using SerialLookup = std::function<std::string(const std::string& serial)>;

// Starts the listeners ISUP_ALARM_MODE needs (mqtt: TCP; tcp: TCP and UDP; udp: UDP).
// False when the SDK or a listener fails; events then stay off.
bool startAlarm(const Config& cfg, EventRing* ring, SerialLookup lookup);
void stopAlarm();

// ISUP 5.0: the alarm side needs each recorder's session key too (from ENUM_DEV_SESSIONKEY).
void alarmSetSessionKey(NET_EHOME_DEV_SESSIONKEY* key);

// 0 UDP only, 1 UDP and TCP, 2 MQTT (dwAlarmServerType in the registration reply).
int alarmServerType(const std::string& mode);

// Fills the alarm server fields of the ENUM_DEV_ON reply. Only fields that sit at the same
// place in NET_EHOME_SERVER_INFO and NET_EHOME_SERVER_INFO_V50 are written (checked in tests).
void fillAlarmServer(NET_EHOME_SERVER_INFO* srv, const Config& cfg);
