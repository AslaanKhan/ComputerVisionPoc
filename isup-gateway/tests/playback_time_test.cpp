// Checks the playback time parsing and the struct layouts the SDK is given. Build and run in
// the build stage (see README, "Tests"); prints "ok" and exits 0 when everything holds.
#include <cassert>
#include <cstddef>
#include <cstdio>
#include "HCISUPPublic.h"
#include "HCISUPCMS.h"
#include "HCISUPStream.h"
#include "playback.h"

int main() {
    DeviceTime a, b;
    assert(parseDeviceTime("20261221T101500", a));
    assert(a.year == 2026 && a.month == 12 && a.day == 21 && a.hour == 10 && a.minute == 15 && a.second == 0);
    assert(!parseDeviceTime("20261321T101500", b));   // month 13
    assert(!parseDeviceTime("20260229T000000", b));   // not a leap year
    assert(parseDeviceTime("20280229T000000", b));    // leap year
    assert(!parseDeviceTime("20261221T245900", b));
    assert(!parseDeviceTime("20261221 101500", b));
    assert(!parseDeviceTime("", b));
    assert(parseDeviceTime("20261222T101500", b));
    assert(secondsBetween(a, b) == 86400);
    assert(parseDeviceTime("20261231T235959", a) && parseDeviceTime("20270101T000000", b));
    assert(secondsBetween(a, b) == 1);
    // 64-bit Linux layouts (OS_POSIX64): pointers in the callback info sit right after the
    // stream-format byte, as the SDK expects.
    static_assert(sizeof(void*) == 8, "64-bit build expected");
    assert(offsetof(NET_EHOME_PLAYBACK_NEWLINK_CB_INFO, fnPlayBackDataCB) == 280);
    assert(offsetof(NET_EHOME_PLAYBACK_NEWLINK_CB_INFO, pUserData) == 288);
    assert(sizeof(NET_EHOME_PLAYBACK_INFO_IN) == 656);
    printf("ok\n");
    return 0;
}
