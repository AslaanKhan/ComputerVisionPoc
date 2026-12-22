#include "playback.h"
#include <chrono>
#include <cstdio>
#include <cstring>
#include <map>
#include <regex>
#include <vector>
#include "HCISUPPublic.h"
#include "HCISUPCMS.h"
#include "HCISUPStream.h"
#include "log_safe.h"

namespace {

// A viewer reads at the video's own pace (ffmpeg -re), so a device that sends faster fills
// the queue. Past HIGH the viewer's thread pauses the device's upload and resumes it below
// LOW. Only past HARD (a device that ignores the pause) is the SDK thread held back briefly,
// and then data is dropped.
const size_t HIGH_WATER_BYTES = 8 * 1024 * 1024;
const size_t LOW_WATER_BYTES = 2 * 1024 * 1024;
const size_t HARD_LIMIT_BYTES = 48 * 1024 * 1024;
const int ROOM_WAIT_MS = 1000;        // longest an SDK thread is held back per chunk
const int TYPES_LOGGED = 4;
const int LINK_WAIT_MS = 20000;       // the device must link its upload within this
const int OPEN_QUEUE_WAIT_MS = 30000; // longest a request waits for another open to finish
const BYTE PLAYBACK_BY_TIME = 1;
const BYTE PACKAGE_PS = 0;
const BYTE LINK_TCP = 0;
const BYTE TIME_DEVICE_LOCAL = 0;
const BYTE ANY_RECORDED_STREAM = 0;   // the device sends whichever stream it recorded

std::mutex g_mu;  // guards g_sessions, g_links and g_pending; never held across an SDK call
std::vector<std::shared_ptr<PlaybackSession>> g_sessions;
std::map<long, std::shared_ptr<PlaybackSession>> g_links;  // link handle -> session
std::shared_ptr<PlaybackSession> g_pending;                // the one session waiting for its link
std::map<std::string, unsigned long> g_latest;              // "<device>/<channel>" -> newest request
std::timed_mutex g_openMu;                                  // one open at a time, until linked
long g_listen = -1;

std::shared_ptr<PlaybackSession> findByLink(long linkHandle) {
    std::lock_guard<std::mutex> lock(g_mu);
    auto it = g_links.find(linkHandle);
    return it == g_links.end() ? nullptr : it->second;
}

void noteType(const std::shared_ptr<PlaybackSession>& s, const NET_EHOME_PLAYBACK_DATA_CB_INFO* info) {
    {
        std::lock_guard<std::mutex> lock(s->mu);
        if (s->typesSeen >= TYPES_LOGGED) return;
        s->typesSeen += 1;
    }
    const BYTE* p = info->pData;
    unsigned b0 = p && info->dwDataLen > 3 ? p[0] : 0, b3 = p && info->dwDataLen > 3 ? p[3] : 0;
    printf("playback data (session %ld): type %u, %u bytes, starts %02x..%02x\n", s->sessionId,
           (unsigned)info->dwType, (unsigned)info->dwDataLen, b0, b3);
}

// Queues one chunk; when the viewer is far behind, holds the SDK thread back for a while
// (the device then slows down) and only drops data after that.
void queueChunk(const std::shared_ptr<PlaybackSession>& s, const BYTE* data, DWORD len) {
    std::unique_lock<std::mutex> lock(s->mu);
    if (s->queued > HARD_LIMIT_BYTES) {
        s->cv.wait_for(lock, std::chrono::milliseconds(ROOM_WAIT_MS),
                       [&] { return s->ended || s->queued < HARD_LIMIT_BYTES; });
    }
    if (s->ended) return;
    if (s->queued > HARD_LIMIT_BYTES) { s->dropped += len; return; }
    s->chunks.emplace_back((const char*)data, len);
    s->queued += len;
    s->cv.notify_all();
}

void markEnded(const std::shared_ptr<PlaybackSession>& s) {
    std::lock_guard<std::mutex> lock(s->mu);
    s->ended = true;
    s->cv.notify_all();
}

// The header's defines say 1 = system header, 2 = data, 3 = end; the struct's comment says
// 0 = header, 1 = data. So everything is passed on except the end marker, HLS indexes and
// Hikvision's 40-byte "IMKH" media header (which is not MPEG-PS). The first few types seen
// are logged, so a device that numbers them differently shows up in the log.
BOOL CALLBACK onData(LONG, NET_EHOME_PLAYBACK_DATA_CB_INFO* info, void* user) {
    if (!info) return TRUE;
    auto s = findByLink((long)(intptr_t)user);
    if (!s) return TRUE;
    noteType(s, info);
    if (info->dwType == NET_EHOME_STREAMEND) { markEnded(s); return TRUE; }
    if (!info->pData || !info->dwDataLen || info->dwType == NET_EHOME_HLS) return TRUE;
    if (info->dwDataLen >= 4 && memcmp(info->pData, "IMKH", 4) == 0) return TRUE;
    queueChunk(s, info->pData, info->dwDataLen);
    return TRUE;
}

// Opens are serialised, so the link belongs to the one pending session. A session id, when
// both sides have one, must match as well.
// A session id or channel the link carries must match the pending session's (0 = not given).
bool linkMatches(const NET_EHOME_PLAYBACK_NEWLINK_CB_INFO* info, const std::shared_ptr<PlaybackSession>& s) {
    if (info->lSessionID > 0 && s->sessionId > 0 && info->lSessionID != s->sessionId) return false;
    return info->dwChannelNo == 0 || (int)info->dwChannelNo == s->channel;
}

// Anyone who reaches the playback port can trigger "link refused": at most once a minute.
LogLimiter g_refusedLog;

BOOL CALLBACK onNewLink(LONG linkHandle, NET_EHOME_PLAYBACK_NEWLINK_CB_INFO* info, void*) {
    if (!info) return FALSE;
    std::shared_ptr<PlaybackSession> s;
    {
        // Lock order g_mu -> s->mu, as everywhere else; a stopped session takes no link.
        std::lock_guard<std::mutex> lock(g_mu);
        s = g_pending;
        if (!s || !linkMatches(info, s)) {
            unsigned long suppressed = 0;
            if (g_refusedLog.allow("playback link", logClockS(), suppressed)) {
                printf("playback link refused: no pending playback for session %ld, channel %u%s\n",
                       (long)info->lSessionID, (unsigned)info->dwChannelNo, suppressedNote(suppressed).c_str());
            }
            return FALSE;
        }
        std::lock_guard<std::mutex> slock(s->mu);
        if (s->stopped) return FALSE;
        g_pending = nullptr;
        g_links[linkHandle] = s;
        s->linkHandle = linkHandle;
        s->linked = true;
        s->cv.notify_all();
    }
    info->fnPlayBackDataCB = onData;
    info->pUserData = (void*)(intptr_t)linkHandle;
    info->byStreamFormat = PACKAGE_PS;
    return TRUE;
}

void toEhomeTime(const DeviceTime& t, NET_EHOME_TIME& out) {
    memset(&out, 0, sizeof(out));
    out.wYear = (WORD)t.year;
    out.byMonth = (BYTE)t.month;
    out.byDay = (BYTE)t.day;
    out.byHour = (BYTE)t.hour;
    out.byMinute = (BYTE)t.minute;
    out.bySecond = (BYTE)t.second;
}

// Days since 1970-01-01 for a proleptic Gregorian date (Howard Hinnant's days_from_civil).
long long daysFromCivil(int y, int m, int d) {
    y -= m <= 2;
    const long long era = (y >= 0 ? y : y - 399) / 400;
    const unsigned yoe = (unsigned)(y - era * 400);
    const unsigned doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
    const unsigned doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    return era * 146097 + (long long)doe - 719468;
}

int daysInMonth(int y, int m) {
    static const int days[] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
    bool leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    return m == 2 && leap ? 29 : days[m - 1];
}

bool startOnDevice(const Config& cfg, long userId, int channel, const DeviceTime& start, const DeviceTime& end,
                   long& sessionId, std::string& error) {
    NET_EHOME_PLAYBACK_INFO_IN in;
    memset(&in, 0, sizeof(in));
    in.dwSize = sizeof(in);
    in.dwChannel = (DWORD)channel;
    in.byPlayBackMode = PLAYBACK_BY_TIME;
    in.byStreamPackage = PACKAGE_PS;
    in.byLinkMode = LINK_TCP;
    toEhomeTime(start, in.unionPlayBackMode.struPlayBackbyTime.struStartTime);
    toEhomeTime(end, in.unionPlayBackMode.struPlayBackbyTime.struStopTime);
    in.unionPlayBackMode.struPlayBackbyTime.byLocalOrUTC = TIME_DEVICE_LOCAL;
    in.unionPlayBackMode.struPlayBackbyTime.byStreamType = ANY_RECORDED_STREAM;
    strncpy(in.struStreamSever.szIP, cfg.publicIp.c_str(), sizeof(in.struStreamSever.szIP) - 1);
    in.struStreamSever.wPort = (WORD)cfg.playbackPort;
    NET_EHOME_PLAYBACK_INFO_OUT out;
    memset(&out, 0, sizeof(out));
    if (!NET_ECMS_StartPlayBack(userId, &in, &out)) {
        error = "start playback refused, error " + std::to_string(NET_ECMS_GetLastError());
        return false;
    }
    sessionId = out.lSessionID;
    return true;
}

// Pauses (or resumes) the device's upload of one playback. False when the device refused.
bool operate(const std::shared_ptr<PlaybackSession>& s, bool pause) {
    NET_EHOME_PLAYBACK_PAUSE_RESTART_PARAM p;
    memset(&p, 0, sizeof(p));
    p.lSessionID = s->sessionId;
    return NET_ECMS_PlayBackOperate(s->userId, pause ? PLAYBACK_OPERATE_PAUSE : PLAYBACK_OPERATE_RESTART, &p);
}

// Marks this request as the newest for its device and channel; returns its number.
unsigned long noteRequest(const std::string& key) {
    std::lock_guard<std::mutex> lock(g_mu);
    return ++g_latest[key];
}

bool isNewest(const std::string& key, unsigned long id) {
    std::lock_guard<std::mutex> lock(g_mu);
    return g_latest[key] == id;
}

bool pushToListener(long userId, long sessionId, std::string& error) {
    NET_EHOME_PUSHPLAYBACK_IN pin;
    memset(&pin, 0, sizeof(pin));
    pin.dwSize = sizeof(pin);
    pin.lSessionID = sessionId;
    NET_EHOME_PUSHPLAYBACK_OUT pout;
    memset(&pout, 0, sizeof(pout));
    pout.dwSize = sizeof(pout);
    if (!NET_ECMS_StartPushPlayBack(userId, &pin, &pout)) {
        error = "push playback refused, error " + std::to_string(NET_ECMS_GetLastError());
        return false;
    }
    return true;
}

}  // namespace

bool parseDeviceTime(const std::string& text, DeviceTime& t) {
    static const std::regex re("^([0-9]{4})([0-9]{2})([0-9]{2})T([0-9]{2})([0-9]{2})([0-9]{2})$");
    std::smatch m;
    if (!std::regex_match(text, m, re)) return false;
    t.year = std::stoi(m[1]); t.month = std::stoi(m[2]); t.day = std::stoi(m[3]);
    t.hour = std::stoi(m[4]); t.minute = std::stoi(m[5]); t.second = std::stoi(m[6]);
    if (t.year < 2000 || t.year > 2099 || t.month < 1 || t.month > 12) return false;
    if (t.day < 1 || t.day > daysInMonth(t.year, t.month)) return false;
    return t.hour < 24 && t.minute < 60 && t.second < 60;
}

long long secondsBetween(const DeviceTime& a, const DeviceTime& b) {
    auto secs = [](const DeviceTime& t) {
        return daysFromCivil(t.year, t.month, t.day) * 86400LL + t.hour * 3600LL + t.minute * 60LL + t.second;
    };
    return secs(b) - secs(a);
}

bool startPlaybackListen(const Config& cfg) {
    NET_EHOME_PLAYBACK_LISTEN_PARAM p;
    memset(&p, 0, sizeof(p));
    strcpy(p.struIPAdress.szIP, "0.0.0.0");
    p.struIPAdress.wPort = (WORD)cfg.playbackPort;
    p.fnNewLinkCB = onNewLink;
    p.byLinkMode = LINK_TCP;
    g_listen = NET_ESTREAM_StartListenPlayBack(&p);
    if (g_listen < 0) printf("playback listen failed, error %u\n", NET_ESTREAM_GetLastError());
    return g_listen >= 0;
}

void stopPlaybackListen() {
    if (g_listen >= 0) NET_ESTREAM_StopListenPlayBack(g_listen);
    g_listen = -1;
}

std::shared_ptr<PlaybackSession> openPlayback(const Config& cfg, const std::string& deviceId, long userId,
                                              int channel, const DeviceTime& start, const DeviceTime& end,
                                              size_t maxSessions, std::string& error, int& status) {
    const std::string key = deviceId + "/" + std::to_string(channel);
    const unsigned long request = noteRequest(key);
    std::unique_lock<std::timed_mutex> opening(g_openMu, std::chrono::milliseconds(OPEN_QUEUE_WAIT_MS));
    status = 429;
    if (!opening.owns_lock()) { error = "busy starting another playback"; return nullptr; }
    // A viewer that seeks again before this one started no longer wants this one.
    if (!isNewest(key, request)) { status = 409; error = "replaced by a newer request"; return nullptr; }
    if (openPlaybackCount() >= maxSessions) { error = "too many playbacks"; return nullptr; }
    status = 502;
    auto s = std::make_shared<PlaybackSession>();
    s->deviceId = deviceId;
    s->userId = userId;
    s->channel = channel;
    if (!startOnDevice(cfg, userId, channel, start, end, s->sessionId, error)) return nullptr;
    {
        // Registered before the push: the device only links after it.
        std::lock_guard<std::mutex> lock(g_mu);
        g_sessions.push_back(s);
        g_pending = s;
    }
    if (!pushToListener(userId, s->sessionId, error)) { stopPlayback(s); return nullptr; }
    bool linked;
    {
        std::unique_lock<std::mutex> lock(s->mu);
        linked = s->cv.wait_for(lock, std::chrono::milliseconds(LINK_WAIT_MS), [&] { return s->linked || s->ended; }) && s->linked;
    }
    if (!linked) {
        status = 504;
        error = "the recorder did not start sending the recording";
        stopPlayback(s);
        return nullptr;
    }
    status = 200;
    return s;
}

void stopPlayback(const std::shared_ptr<PlaybackSession>& s) {
    long link;
    bool online;
    {
        std::lock_guard<std::mutex> lock(s->mu);
        if (s->stopped) return;
        s->stopped = true;
        s->ended = true;
        link = s->linkHandle;
        online = !s->deviceGone;
        s->cv.notify_all();
    }
    {
        std::lock_guard<std::mutex> lock(g_mu);
        for (auto it = g_sessions.begin(); it != g_sessions.end(); ++it) {
            if (*it == s) { g_sessions.erase(it); break; }
        }
        if (link >= 0) g_links.erase(link);
        if (g_pending == s) g_pending = nullptr;
    }
    if (link >= 0) NET_ESTREAM_StopPlayBack(link);
    // After the device went offline its userId may already belong to another device.
    if (online) NET_ECMS_StopPlayBack(s->userId, s->sessionId);
}

void closeDevicePlaybacks(long userId) {
    std::vector<std::shared_ptr<PlaybackSession>> mine;
    {
        std::lock_guard<std::mutex> lock(g_mu);
        for (auto& s : g_sessions) if (s->userId == userId) mine.push_back(s);
    }
    for (auto& s : mine) {
        {
            std::lock_guard<std::mutex> lock(s->mu);
            s->deviceGone = true;
        }
        stopPlayback(s);
    }
}

size_t openPlaybackCount() {
    std::lock_guard<std::mutex> lock(g_mu);
    return g_sessions.size();
}

// Pauses the device's upload above HIGH and resumes it below LOW. Called without s->mu held
// (the SDK call may take a while); a refused pause is not retried for this session.
void pace(const std::shared_ptr<PlaybackSession>& s, size_t queued, bool paused, bool refused) {
    if (!paused && !refused && queued > HIGH_WATER_BYTES) {
        bool ok = operate(s, true);
        std::lock_guard<std::mutex> lock(s->mu);
        s->devicePaused = ok;
        s->pauseRefused = !ok;
        if (!ok) printf("playback pause refused (session %ld), error %u\n", s->sessionId, NET_ECMS_GetLastError());
    } else if (paused && queued < LOW_WATER_BYTES) {
        operate(s, false);
        std::lock_guard<std::mutex> lock(s->mu);
        s->devicePaused = false;
    }
}

bool takePlaybackChunk(const std::shared_ptr<PlaybackSession>& s, std::string& out, int waitMs) {
    size_t queued;
    bool paused, refused, more;
    {
        std::unique_lock<std::mutex> lock(s->mu);
        s->cv.wait_for(lock, std::chrono::milliseconds(waitMs), [&] { return s->ended || !s->chunks.empty(); });
        if (!s->chunks.empty()) {
            out.swap(s->chunks.front());
            s->chunks.pop_front();
            s->queued -= out.size();
            s->cv.notify_all();  // a held-back upload may continue
            more = true;
        } else {
            out.clear();
            more = !s->ended;
        }
        queued = s->queued;
        paused = s->devicePaused;
        refused = s->pauseRefused;
        if (s->ended) return more;
    }
    pace(s, queued, paused, refused);
    return more;
}
