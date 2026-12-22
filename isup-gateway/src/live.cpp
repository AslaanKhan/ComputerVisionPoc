#include "live.h"
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <vector>
#include "HCISUPPublic.h"
#include "HCISUPCMS.h"
#include "HCISUPStream.h"
#include "log_safe.h"

namespace {

const size_t MAX_QUEUED_BYTES = 8 * 1024 * 1024;  // a stalled viewer drops data past this
const int STREAM_DATA = 2;                          // NET_DVR_STREAMDATA

// Session ids are only unique per device, so sessions are keyed by both.
using Key = std::pair<std::string, long>;
std::mutex g_mu;  // guards g_sessions and g_keys; never held across an SDK call
std::map<Key, std::shared_ptr<LiveSession>> g_sessions;
std::map<long, Key> g_keys;  // link handle -> session, for the data callback
long g_listen = -1;

std::shared_ptr<LiveSession> findByLink(long linkHandle) {
    std::lock_guard<std::mutex> lock(g_mu);
    auto k = g_keys.find(linkHandle);
    if (k == g_keys.end()) return nullptr;
    auto it = g_sessions.find(k->second);
    return it == g_sessions.end() ? nullptr : it->second;
}

// pUserData carries the link handle we registered, so no assumption is made about the
// SDK's preview handle numbering.
void CALLBACK onData(LONG, NET_EHOME_PREVIEW_CB_MSG* msg, void* user) {
    if (!msg || msg->byDataType != STREAM_DATA || !msg->pRecvdata || !msg->dwDataLen) return;
    auto s = findByLink((long)(intptr_t)user);
    if (!s) return;
    std::lock_guard<std::mutex> lock(s->mu);
    if (s->closed || s->queued > MAX_QUEUED_BYTES) return;
    s->chunks.emplace_back((const char*)msg->pRecvdata, msg->dwDataLen);
    s->queued += msg->dwDataLen;
    s->cv.notify_one();
}

// The link only carries the session id (this SDK leaves szDeviceID empty), so it must
// match exactly one session still waiting for its upload; ambiguous links are refused.
std::shared_ptr<LiveSession> pendingFor(const std::string& deviceId, long sessionId, Key& key) {
    std::lock_guard<std::mutex> lock(g_mu);
    std::shared_ptr<LiveSession> match;
    for (auto& kv : g_sessions) {
        if (kv.first.second != sessionId) continue;
        if (!deviceId.empty() && kv.first.first != deviceId) continue;
        std::lock_guard<std::mutex> slock(kv.second->mu);
        if (kv.second->linked || kv.second->closed) continue;
        if (match) return nullptr;
        match = kv.second;
        key = kv.first;
    }
    return match;
}

// Anyone who reaches the video port can trigger "link refused": at most once a minute.
LogLimiter g_refusedLog;

BOOL CALLBACK onNewLink(LONG linkHandle, NET_EHOME_NEWLINK_CB_MSG* msg, void*) {
    if (!msg) return FALSE;
    std::string deviceId((const char*)msg->szDeviceID, strnlen((const char*)msg->szDeviceID, MAX_DEVICE_ID_LEN));
    Key key;
    auto s = pendingFor(deviceId, (long)msg->iSessionID, key);
    if (!s) {
        unsigned long suppressed = 0;
        if (g_refusedLog.allow("stream link", logClockS(), suppressed)) {
            printf("stream link refused: no single pending session %ld%s\n", (long)msg->iSessionID,
                   suppressedNote(suppressed).c_str());
        }
        return FALSE;
    }
    {
        std::lock_guard<std::mutex> lock(s->mu);
        if (s->closed || s->linked) return FALSE;  // stopped meanwhile, or a second link
        s->linkHandle = linkHandle;
        s->linked = true;
        s->cv.notify_one();
    }
    {
        std::lock_guard<std::mutex> lock(g_mu);
        g_keys[linkHandle] = key;
    }
    msg->fnPreviewDataCB = onData;
    msg->pUserData = (void*)(intptr_t)linkHandle;
    msg->byStreamFormat = 0;  // PS
    return TRUE;
}

}  // namespace

bool startSms(const Config& cfg) {
    if (!NET_ESTREAM_Init()) return false;
    if (std::getenv("ISUP_SDK_LOG")) NET_ESTREAM_SetLogToFile(3, (char*)"/tmp/sdklog/", false);
    NET_EHOME_LISTEN_PREVIEW_CFG p;
    memset(&p, 0, sizeof(p));
    strcpy(p.struIPAdress.szIP, "0.0.0.0");
    p.struIPAdress.wPort = (WORD)cfg.smsPort;
    p.fnNewLinkCB = onNewLink;
    p.byLinkMode = 0;  // TCP
    g_listen = NET_ESTREAM_StartListenPreview(&p);
    if (g_listen < 0) printf("stream listen failed, error %u\n", NET_ESTREAM_GetLastError());
    return g_listen >= 0;
}

void stopSms() {
    if (g_listen >= 0) NET_ESTREAM_StopListenPreview(g_listen);
    NET_ESTREAM_Fini();
}

std::shared_ptr<LiveSession> openLive(const Config& cfg, const std::string& deviceId, long userId,
                                      int channel, int streamType, std::string& error) {
    NET_EHOME_PREVIEWINFO_IN_V11 in;
    memset(&in, 0, sizeof(in));
    in.iChannel = channel;
    in.dwStreamType = (DWORD)streamType;
    in.dwLinkMode = 0;  // TCP
    strncpy(in.struStreamSever.szIP, cfg.publicIp.c_str(), sizeof(in.struStreamSever.szIP) - 1);
    in.struStreamSever.wPort = (WORD)cfg.smsPort;
    NET_EHOME_PREVIEWINFO_OUT out;
    memset(&out, 0, sizeof(out));
    if (!NET_ECMS_StartGetRealStreamV11(userId, &in, &out)) {
        error = "start stream refused, error " + std::to_string(NET_ECMS_GetLastError());
        return nullptr;
    }

    auto s = std::make_shared<LiveSession>();
    s->deviceId = deviceId;
    s->userId = userId;
    s->sessionId = out.lSessionID;
    {
        // Registered before the push: in ISUP 5.0 the device only links after it.
        std::lock_guard<std::mutex> lock(g_mu);
        g_sessions[Key{deviceId, s->sessionId}] = s;
    }
    NET_EHOME_PUSHSTREAM_IN pin;
    memset(&pin, 0, sizeof(pin));
    pin.dwSize = sizeof(pin);
    pin.lSessionID = s->sessionId;
    NET_EHOME_PUSHSTREAM_OUT pout;
    memset(&pout, 0, sizeof(pout));
    pout.dwSize = sizeof(pout);
    if (!NET_ECMS_StartPushRealStream(userId, &pin, &pout)) {
        error = "push stream refused, error " + std::to_string(NET_ECMS_GetLastError());
        closeLive(s);
        return nullptr;
    }
    return s;
}

void closeLive(const std::shared_ptr<LiveSession>& s) {
    long link;
    bool wasOnline;
    {
        std::lock_guard<std::mutex> lock(s->mu);
        if (s->closed) return;
        s->closed = true;
        link = s->linkHandle;
        wasOnline = !s->deviceGone;
        s->cv.notify_all();
    }
    {
        std::lock_guard<std::mutex> lock(g_mu);
        auto it = g_sessions.find(Key{s->deviceId, s->sessionId});
        if (it != g_sessions.end() && it->second == s) g_sessions.erase(it);
        if (link >= 0) g_keys.erase(link);
    }
    if (link >= 0) NET_ESTREAM_StopPreview(link);
    // After the device went offline its userId may already belong to another device.
    if (wasOnline) NET_ECMS_StopGetRealStream(s->userId, s->sessionId);
}

void closeDeviceSessions(long userId) {
    std::vector<std::shared_ptr<LiveSession>> mine;
    {
        std::lock_guard<std::mutex> lock(g_mu);
        for (auto& kv : g_sessions) if (kv.second->userId == userId) mine.push_back(kv.second);
    }
    for (auto& s : mine) {
        {
            std::lock_guard<std::mutex> lock(s->mu);
            s->deviceGone = true;
        }
        closeLive(s);
    }
}

bool takeChunk(const std::shared_ptr<LiveSession>& s, std::string& out, int waitMs) {
    std::unique_lock<std::mutex> lock(s->mu);
    s->cv.wait_for(lock, std::chrono::milliseconds(waitMs),
                   [&] { return s->closed || !s->chunks.empty(); });
    if (!s->chunks.empty()) {
        out.swap(s->chunks.front());
        s->chunks.pop_front();
        s->queued -= out.size();
        return true;
    }
    out.clear();
    return !s->closed;
}

size_t openSessionCount() {
    std::lock_guard<std::mutex> lock(g_mu);
    return g_sessions.size();
}
