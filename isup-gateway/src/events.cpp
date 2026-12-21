#include "events.h"
#include <algorithm>
#include <cctype>
#include <cstdlib>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <map>

namespace {

long long nowMs() {
    using namespace std::chrono;
    return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
}

std::string lower(std::string s) {
    for (auto& c : s) c = (char)std::tolower((unsigned char)c);
    return s;
}

std::string trim(const std::string& s) {
    size_t a = s.find_first_not_of(" \t\r\n");
    if (a == std::string::npos) return "";
    size_t b = s.find_last_not_of(" \t\r\n");
    return s.substr(a, b - a + 1);
}

// Text of the first <tag>...</tag> (attributes allowed on the open tag); "" when absent.
std::string xmlField(const std::string& xml, const std::string& tag) {
    size_t at = 0;
    while ((at = xml.find("<" + tag, at)) != std::string::npos) {
        size_t after = at + 1 + tag.size();
        if (after < xml.size() && (xml[after] == '>' || xml[after] == ' ')) {
            size_t open = xml.find('>', after);
            if (open == std::string::npos) return "";
            size_t close = xml.find("</" + tag + ">", open);
            if (close == std::string::npos) return "";
            return trim(xml.substr(open + 1, close - open - 1));
        }
        at = after;
    }
    return "";
}

// Value of the first "key": "text" or "key": number; "" when absent. Enough for the flat
// fields of an ISAPI event; nested objects are not walked.
std::string jsonField(const std::string& json, const std::string& key) {
    size_t at = json.find("\"" + key + "\"");
    if (at == std::string::npos) return "";
    size_t colon = json.find(':', at + key.size() + 2);
    if (colon == std::string::npos) return "";
    size_t v = json.find_first_not_of(" \t\r\n", colon + 1);
    if (v == std::string::npos) return "";
    if (json[v] == '"') {
        std::string out;
        for (size_t i = v + 1; i < json.size() && json[i] != '"'; i++) {
            if (json[i] == '\\' && i + 1 < json.size()) i++;
            out += json[i];
        }
        return out;
    }
    size_t end = json.find_first_of(",}] \t\r\n", v);
    return json.substr(v, end == std::string::npos ? std::string::npos : end - v);
}

int toInt(const std::string& s) {
    if (s.empty() || !std::isdigit((unsigned char)s[0])) return 0;
    long n = std::strtol(s.c_str(), nullptr, 10);
    return (n > 0 && n < 100000) ? (int)n : 0;
}

std::string stateFromIsapi(const std::string& s) {
    std::string l = lower(s);
    if (l == "active") return "start";
    if (l == "inactive") return "stop";
    return "pulse";
}

// "2026-12-21T10:15:00+05:30" -> "+05:30"; "...Z" -> "+00:00"; else "".
std::string offsetOf(const std::string& t) {
    if (!t.empty() && (t.back() == 'Z' || t.back() == 'z')) return "+00:00";
    if (t.size() < 6) return "";
    std::string tail = t.substr(t.size() - 6);
    if ((tail[0] == '+' || tail[0] == '-') && tail[3] == ':') return tail;
    return "";
}

// Fills the parts shared by the XML and JSON forms; false when there is no eventType.
bool fillIsapi(GatewayEvent& out, const std::string& type, const std::string& state, const std::string& chan,
               const std::string& dynChan, const std::string& time, const std::string& desc, const std::string& io) {
    if (type.empty()) return false;
    out.rawType = type;
    out.type = typeFromIsapi(type);
    out.state = stateFromIsapi(state);
    out.channel = toInt(chan) ? toInt(chan) : toInt(dynChan);
    out.deviceTime = time;
    out.utcOffset = offsetOf(time);
    out.description = desc;
    if (toInt(io)) out.detailJson = "\"alarmInput\":" + std::to_string(toInt(io));
    return true;
}

unsigned u32(const unsigned char* p) { return p[0] | (p[1] << 8) | (p[2] << 16) | ((unsigned)p[3] << 24); }
unsigned u16(const unsigned char* p) { return p[0] | (p[1] << 8); }

const char* hddStatusText(unsigned s) {
    static const char* names[] = {"active", "sleeping", "abnormal", "sleepingError", "unformatted",
                                  "disconnected", "formatting"};
    return s < 7 ? names[s] : "unknown";
}

// The status union (alarm codes 700-705) as JSON fields; sets the channel where there is one.
std::string statusDetail(unsigned type, const unsigned char* st, int& channel) {
    char buf[192];
    buf[0] = 0;
    switch (type) {
        case 700: snprintf(buf, sizeof(buf), "\"deviceStatus\":%u", st[0]); break;
        case 701:
            channel = (int)u16(st);
            snprintf(buf, sizeof(buf), "\"enabled\":%s,\"online\":%s,\"signal\":%s,\"recording\":%s",
                     st[2] & 1 ? "true" : "false", st[2] & 2 ? "true" : "false",
                     st[2] & 4 ? "true" : "false", st[2] & 8 ? "true" : "false");
            break;
        case 702:
            snprintf(buf, sizeof(buf), "\"disk\":%u,\"capacityMB\":%u,\"status\":%u,\"statusText\":\"%s\"",
                     u16(st + 4), u32(st), st[6], hddStatusText(st[6]));
            break;
        case 703:
            snprintf(buf, sizeof(buf),
                     "\"memoryTotalKB\":%u,\"memoryUsedKB\":%u,\"cpuPercent\":%u,\"chassisTempC\":%u,\"backplaneTempC\":%u",
                     u32(st), u32(st + 4), st[8], st[9], st[10]);
            break;
        case 704:
            channel = (int)u16(st + 4);
            snprintf(buf, sizeof(buf), "\"bitrateKbps\":%u,\"clients\":%u", u32(st), st[6]);
            break;
        case 705: snprintf(buf, sizeof(buf), "\"disk\":%u,\"freeMB\":%u", u16(st + 4), u32(st)); break;
        default: break;
    }
    return buf;
}

// Codes whose action field is not start/stop but "it happened" (SDK table in HCISUPAlarm.h).
bool isPulse(unsigned code) {
    return (code >= 16 && code <= 19) || code == 80 || code == 90 || code == 91 || code == 110 ||
           code == 111 || code >= 700;
}

}  // namespace

std::string formatUtcOffset(int hoursByte, int minutesByte) {
    if ((hoursByte & 0xff) == 0xff || (minutesByte & 0xff) == 0xff) return "";
    int h = (signed char)(hoursByte & 0xff), m = (signed char)(minutesByte & 0xff);
    if (h < -12 || h > 14 || m < -59 || m > 59) return "";
    bool negative = h < 0 || m < 0;
    char buf[8];
    snprintf(buf, sizeof(buf), "%c%02d:%02d", negative ? '-' : '+', std::abs(h), std::abs(m));
    return buf;
}

std::string typeFromIsapi(const std::string& eventType) {
    static const std::map<std::string, std::string> names = {
        {"vmd", "motion"}, {"motiondetection", "motion"}, {"videoloss", "videoLoss"},
        {"shelteralarm", "tamper"}, {"tamperdetection", "tamper"}, {"tamper", "tamper"},
        {"diskfull", "hddFull"}, {"hdfull", "hddFull"}, {"diskerror", "hddError"}, {"hderror", "hddError"},
        {"linedetection", "lineCrossing"}, {"fielddetection", "intrusion"},
        {"regionentrance", "regionEntrance"}, {"regionexiting", "regionExit"}, {"io", "alarmInput"},
        {"facedetection", "faceDetection"}, {"scenechangedetection", "sceneChange"}, {"defocus", "defocus"},
        {"audioexception", "audioException"}, {"illaccess", "illegalAccess"}, {"illegalaccess", "illegalAccess"},
        {"recordexception", "recordException"}, {"nicbroken", "networkDisconnected"},
        {"ipconflict", "ipConflict"}, {"videomismatch", "videoMismatch"}, {"badvideo", "badVideo"},
        {"pir", "pir"}, {"loitering", "loitering"}, {"group", "crowd"}, {"rapidmove", "fastMoving"},
        {"parking", "parking"}, {"unattendedbaggage", "objectLeft"}, {"attendedbaggage", "objectTaken"},
    };
    auto it = names.find(lower(eventType));
    return it == names.end() ? "other" : it->second;
}

std::string typeFromEhome(unsigned code) {
    static const std::map<unsigned, std::string> names = {
        {0, "hddFull"}, {1, "hddError"}, {5, "videoLoss"}, {6, "alarmInput"}, {7, "tamper"}, {8, "motion"},
        {9, "videoMismatch"}, {11, "pir"}, {12, "wirelessAlarm"}, {13, "callHelp"}, {14, "armDisarm"},
        {15, "privacy"}, {16, "pictureUploadFailed"}, {17, "recordException"}, {18, "upgradeFailed"},
        {19, "illegalAccess"}, {80, "soundLimit"}, {97, "faceDetection"}, {98, "defocus"},
        {99, "audioException"}, {100, "sceneChange"}, {101, "lineCrossing"}, {102, "regionEntrance"},
        {103, "regionExit"}, {104, "intrusion"}, {105, "loitering"}, {106, "objectLeftOrTaken"},
        {107, "parking"}, {108, "fastMoving"}, {109, "crowd"}, {112, "objectLeft"}, {113, "objectTaken"},
        {700, "deviceStatus"}, {701, "channelStatus"}, {702, "hddStatus"}, {703, "deviceHealth"},
        {704, "channelHealth"}, {705, "hddHealth"}, {706, "recordException"},
    };
    auto it = names.find(code);
    return it == names.end() ? "other" : it->second;
}

bool eventFromRawAlarm(const RawAlarm& raw, GatewayEvent& out) {
    out.deviceId = raw.deviceId;
    out.type = typeFromEhome(raw.type);
    out.rawType = "ehome:" + std::to_string(raw.type);
    out.state = isPulse(raw.type) ? "pulse" : (raw.action == 0 ? "start" : "stop");
    out.deviceTime = raw.time;
    out.utcOffset = formatUtcOffset(raw.tzHours, raw.tzMinutes);
    out.source = "ehome";
    out.retransmitted = raw.retransmitted;
    out.description = raw.type == 18 ? raw.remark : "";  // firmware version for an upgrade failure
    out.channel = 0;
    if (raw.type == 0 || raw.type == 1) {
        out.detailJson = "\"disk\":" + std::to_string(raw.diskNumber);
    } else if (raw.type == 6) {
        out.detailJson = "\"alarmInput\":" + std::to_string(raw.alarmInChannel);
    } else if (raw.type >= 700 && raw.type <= 705) {
        out.detailJson = statusDetail(raw.type, raw.status, out.channel);
    } else if (raw.type == 5 || raw.type == 7 || raw.type == 8 || raw.type == 16 || (raw.type >= 97 && raw.type <= 115)) {
        out.channel = (int)raw.videoChannel;
    }
    return true;
}

bool eventFromIsapiXml(const std::string& xml, GatewayEvent& out) {
    if (xml.find("EventNotificationAlert") == std::string::npos) return false;
    out.source = "isapi-xml";
    if (out.deviceId.empty()) out.deviceId = xmlField(xml, "deviceID");
    return fillIsapi(out, xmlField(xml, "eventType"), xmlField(xml, "eventState"), xmlField(xml, "channelID"),
                     xmlField(xml, "dynChannelID"), xmlField(xml, "dateTime"), xmlField(xml, "eventDescription"),
                     xmlField(xml, "inputIOPortID"));
}

bool eventFromIsapiJson(const std::string& json, GatewayEvent& out) {
    out.source = "isapi-json";
    if (out.deviceId.empty()) out.deviceId = jsonField(json, "deviceID");
    return fillIsapi(out, jsonField(json, "eventType"), jsonField(json, "eventState"), jsonField(json, "channelID"),
                     jsonField(json, "dynChannelID"), jsonField(json, "dateTime"),
                     jsonField(json, "eventDescription"), jsonField(json, "inputIOPortID"));
}

std::string jsonString(const std::string& s) {
    std::string out = "\"";
    for (unsigned char c : s) {
        if (c == '"' || c == '\\') { out += '\\'; out += (char)c; }
        else if (c < 0x20) out += ' ';
        else out += (char)c;
    }
    return out + "\"";
}

std::string eventJson(const GatewayEvent& e) {
    std::string out = "{\"seq\":" + std::to_string(e.seq) + ",\"receivedAt\":" + std::to_string(e.receivedAt) +
                      ",\"deviceId\":" + jsonString(e.deviceId) + ",\"type\":" + jsonString(e.type) +
                      ",\"state\":" + jsonString(e.state) + ",\"channel\":" + std::to_string(e.channel) +
                      ",\"deviceTime\":" + jsonString(e.deviceTime) + ",\"utcOffset\":" + jsonString(e.utcOffset) +
                      ",\"rawType\":" + jsonString(e.rawType) + ",\"source\":" + jsonString(e.source) +
                      ",\"description\":" + jsonString(e.description) +
                      ",\"retransmitted\":" + (e.retransmitted ? "true" : "false");
    if (!e.serial.empty()) out += ",\"serial\":" + jsonString(e.serial);
    out += ",\"detail\":{" + e.detailJson + "}}";
    return out;
}

EventRing::EventRing(size_t capacity) : capacity_(std::max<size_t>(capacity, 1)) {}

uint64_t EventRing::push(GatewayEvent e) {
    std::lock_guard<std::mutex> lock(mu_);
    e.seq = nextSeq_++;
    if (e.receivedAt == 0) e.receivedAt = nowMs();
    events_.push_back(std::move(e));
    while (events_.size() > capacity_) events_.pop_front();
    cv_.notify_all();
    return nextSeq_ - 1;
}

std::vector<GatewayEvent> EventRing::after(uint64_t after, size_t limit, const std::string& deviceId,
                                           uint64_t& latest, bool& missed) const {
    std::lock_guard<std::mutex> lock(mu_);
    latest = nextSeq_ - 1;
    missed = !events_.empty() && after + 1 < events_.front().seq;
    std::vector<GatewayEvent> out;
    for (const auto& e : events_) {
        if (out.size() >= limit) break;
        if (e.seq <= after || (!deviceId.empty() && e.deviceId != deviceId)) continue;
        out.push_back(e);
    }
    return out;
}

uint64_t EventRing::latest() const {
    std::lock_guard<std::mutex> lock(mu_);
    return nextSeq_ - 1;
}

bool EventRing::waitAfter(uint64_t after, int waitMs) const {
    std::unique_lock<std::mutex> lock(mu_);
    return cv_.wait_for(lock, std::chrono::milliseconds(waitMs), [&] { return stopped_ || nextSeq_ - 1 > after; }) &&
           !stopped_;
}

void EventRing::stop() {
    std::lock_guard<std::mutex> lock(mu_);
    stopped_ = true;
    cv_.notify_all();
}

bool EventRing::stopped() const {
    std::lock_guard<std::mutex> lock(mu_);
    return stopped_;
}
