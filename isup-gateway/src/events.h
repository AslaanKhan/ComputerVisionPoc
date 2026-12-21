// Live events from recorders (motion, video loss, tamper, disk, line crossing, ...), normalised
// to one JSON shape and kept in a small in-memory ring. No SDK types here, so the parsers and
// the ring are unit-tested without a recorder (tests/events_test.cpp).
#pragma once
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <mutex>
#include <string>
#include <vector>

struct GatewayEvent {
    uint64_t seq = 0;              // assigned by EventRing, strictly increasing from 1
    long long receivedAt = 0;      // gateway clock, unix milliseconds (set by EventRing when 0)
    std::string deviceId;          // recorder's ISUP device ID ("" when it could not be told)
    std::string serial;            // recorder serial from the alarm message, when sent
    std::string type;              // normalised: motion, videoLoss, tamper, hddFull, hddError, ...
    std::string rawType;           // what the recorder called it (ISAPI eventType or EHome code)
    std::string state;             // "start", "stop" or "pulse" (a one-off report)
    int channel = 0;               // camera channel, 0 when the event has none
    std::string deviceTime;        // as the recorder sent it (its own clock)
    std::string utcOffset;         // "+05:30" when the recorder said so, else ""
    std::string source;            // "ehome", "isapi-xml" or "isapi-json"
    std::string description;       // free text from the recorder, may be ""
    std::string detailJson;        // extra fields as a JSON object body ("\"disk\":2"), may be ""
    bool retransmitted = false;    // the recorder re-sent an old event (it was offline)
};

// An EHome alarm (NET_EHOME_ALARM_INFO) copied out of the SDK struct, field by field.
struct RawAlarm {
    std::string deviceId;
    std::string time;              // szAlarmTime, "YYYY-MM-DD HH:MM:SS"
    unsigned type = 0;             // EN_ALARM_TYPE
    unsigned action = 0;           // 0 start, 1 stop (see the SDK table)
    unsigned videoChannel = 0;
    unsigned alarmInChannel = 0;
    unsigned diskNumber = 0;
    std::string remark;
    bool retransmitted = false;
    int tzHours = 0xff;            // signed, 0xff = not given
    int tzMinutes = 0xff;
    unsigned char status[12] = {}; // NET_EHOME_ALARM_STATUS_UNION bytes (little endian)
};

// "+05:30" from the SDK's signed hour/minute bytes; "" when either is 0xff (not given).
std::string formatUtcOffset(int hoursByte, int minutesByte);

// Normalised event name for an ISAPI eventType ("VMD", "videoloss", "shelteralarm", ...).
std::string typeFromIsapi(const std::string& eventType);
// Normalised event name for an EHome alarm code (EN_ALARM_TYPE); "other" when unknown.
std::string typeFromEhome(unsigned code);

bool eventFromRawAlarm(const RawAlarm& raw, GatewayEvent& out);
// ISAPI EventNotificationAlert, as XML or as JSON. False when it is not an event.
bool eventFromIsapiXml(const std::string& xml, GatewayEvent& out);
bool eventFromIsapiJson(const std::string& json, GatewayEvent& out);

std::string jsonString(const std::string& s);  // quoted and escaped
std::string eventJson(const GatewayEvent& e);

// The last `capacity` events. Thread-safe; waiters wake on every push and on stop().
class EventRing {
public:
    explicit EventRing(size_t capacity);
    uint64_t push(GatewayEvent e);
    // Events with seq > `after` (oldest first, at most `limit`), optionally one device only.
    // `latest` is the newest seq in the ring (0 when empty); `missed` is true when events
    // after `after` were already pushed out of the ring.
    std::vector<GatewayEvent> after(uint64_t after, size_t limit, const std::string& deviceId,
                                    uint64_t& latest, bool& missed) const;
    uint64_t latest() const;
    // Waits up to waitMs for an event newer than `after`. False on timeout or after stop().
    bool waitAfter(uint64_t after, int waitMs) const;
    void stop();
    bool stopped() const;

private:
    size_t capacity_;
    mutable std::mutex mu_;
    mutable std::condition_variable cv_;
    std::deque<GatewayEvent> events_;
    uint64_t nextSeq_ = 1;
    bool stopped_ = false;
};
