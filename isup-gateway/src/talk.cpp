#include "talk.h"
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <map>
#include <mutex>
#include <vector>
#include "HCISUPPublic.h"
#include "HCISUPCMS.h"
#include "HCISUPStream.h"
#include "isapi.h"
#include "log_safe.h"

namespace {

const int LINK_WAIT_MS = 15000;
const size_t MAX_DEVICE_AUDIO_BYTES = 256 * 1024;  // the client fell behind: drop the rest
const int LOG_FIRST_FRAMES = 3;
const DWORD SDK_G711U = 1, SDK_G711A = 2;           // dwEncodeType in the voice link callback

const char* sdkCodecName(DWORD t) {
    static const char* names[] = {"G.722.1", "G.711 u-law", "G.711 A-law", "G.726", "AAC", "MP2L2",
                                  "PCM", "MP3", "G.723", "MP1L2", "ADPCM"};
    return t < 11 ? names[t] : "unknown";
}

struct IsupTalk : TalkLink {
    std::string deviceId;
    long userId = -1;
    long sessionId = -1;
    long linkHandle = -1;
    DWORD encodeType = 0;
    int framesLogged = 0;
    std::mutex mu;
    std::condition_variable cv;
    std::string fromDevice;
    bool linked = false, ended = false, deviceGone = false, closed = false;

    G711 deviceCodec() const override { return encodeType == SDK_G711A ? G711::ALaw : G711::MuLaw; }
    bool send(const std::string& frame) override;
    bool take(std::string& out) override;
    void close() override;
};

using Key = std::pair<std::string, long>;
std::mutex g_mu;  // guards g_talks and g_links; never held across an SDK call
std::map<Key, std::shared_ptr<IsupTalk>> g_talks;
std::map<long, Key> g_links;
long g_listen = -1;

std::shared_ptr<IsupTalk> findByLink(long link) {
    std::lock_guard<std::mutex> lock(g_mu);
    auto k = g_links.find(link);
    if (k == g_links.end()) return nullptr;
    auto it = g_talks.find(k->second);
    return it == g_talks.end() ? nullptr : it->second;
}

BOOL CALLBACK onVoiceData(LONG, NET_EHOME_VOICETALK_DATA_CB_INFO* d, void* user) {
    if (!d || !d->pData || !d->dwDataLen) return TRUE;
    auto t = findByLink((long)(intptr_t)user);
    if (!t) return TRUE;
    std::lock_guard<std::mutex> lock(t->mu);
    if (t->framesLogged < LOG_FIRST_FRAMES) {
        // Sizes and the first bytes only, to learn whether the recorder wraps its audio.
        t->framesLogged++;
        const BYTE* p = d->pData;
        printf("talk audio from device (session %ld): %u bytes, starts %02x %02x %02x %02x\n", t->sessionId,
               d->dwDataLen, p[0], d->dwDataLen > 1 ? p[1] : 0, d->dwDataLen > 2 ? p[2] : 0, d->dwDataLen > 3 ? p[3] : 0);
    }
    if (t->ended || t->fromDevice.size() + d->dwDataLen > MAX_DEVICE_AUDIO_BYTES) return TRUE;
    t->fromDevice.append((const char*)d->pData, d->dwDataLen);
    return TRUE;
}

// Matches a voice link to the one talk waiting for it (this SDK may leave szDeviceID empty).
std::shared_ptr<IsupTalk> pendingFor(const std::string& deviceId, long sessionId, Key& key) {
    std::lock_guard<std::mutex> lock(g_mu);
    std::shared_ptr<IsupTalk> match;
    for (auto& kv : g_talks) {
        if (kv.first.second != sessionId || (!deviceId.empty() && kv.first.first != deviceId)) continue;
        std::lock_guard<std::mutex> tlock(kv.second->mu);
        if (kv.second->linked || kv.second->ended) continue;
        if (match) return nullptr;
        match = kv.second;
        key = kv.first;
    }
    return match;
}

// Anyone who reaches the voice port can trigger "link refused": at most once a minute.
LogLimiter g_refusedLog;

BOOL CALLBACK onNewLink(LONG linkHandle, NET_EHOME_VOICETALK_NEWLINK_CB_INFO* info, void*) {
    if (!info) return FALSE;
    std::string deviceId((const char*)info->szDeviceID, strnlen((const char*)info->szDeviceID, NET_EHOME_DEVICEID_LEN));
    Key key;
    auto t = pendingFor(deviceId, (long)info->lSessionID, key);
    if (!t) {
        unsigned long suppressed = 0;
        if (g_refusedLog.allow("talk link", logClockS(), suppressed)) {
            printf("talk link refused: no single pending talk for session %ld%s\n", (long)info->lSessionID,
                   suppressedNote(suppressed).c_str());
        }
        return FALSE;
    }
    {
        std::lock_guard<std::mutex> lock(t->mu);
        if (t->ended || t->linked) return FALSE;
        t->linkHandle = linkHandle;
        t->encodeType = info->dwEncodeType;
        t->linked = true;
        t->cv.notify_all();
    }
    {
        std::lock_guard<std::mutex> lock(g_mu);
        g_links[linkHandle] = key;
    }
    printf("talk linked (session %ld), device codec %s\n", (long)info->lSessionID, sdkCodecName(info->dwEncodeType));
    info->fnVoiceTalkDataCB = onVoiceData;
    info->pUserData = (void*)(intptr_t)linkHandle;
    return TRUE;
}

bool IsupTalk::send(const std::string& frame) {
    long h;
    {
        std::lock_guard<std::mutex> lock(mu);
        if (ended || !linked) return false;
        h = linkHandle;
    }
    NET_EHOME_VOICETALK_DATA d;
    memset(&d, 0, sizeof(d));
    d.pSendBuf = (BYTE*)frame.data();
    d.dwDataLen = (DWORD)frame.size();
    return NET_ESTREAM_SendVoiceTalkData(h, &d) >= 0;
}

bool IsupTalk::take(std::string& out) {
    std::lock_guard<std::mutex> lock(mu);
    out.swap(fromDevice);
    fromDevice.clear();
    return !ended;
}

void IsupTalk::close() {
    long link;
    bool wasOnline;
    {
        std::lock_guard<std::mutex> lock(mu);
        if (closed) return;
        closed = ended = true;
        link = linkHandle;
        wasOnline = !deviceGone;
        cv.notify_all();
    }
    {
        std::lock_guard<std::mutex> lock(g_mu);
        auto it = g_talks.find(Key{deviceId, sessionId});
        if (it != g_talks.end() && it->second.get() == this) g_talks.erase(it);
        if (link >= 0) g_links.erase(link);
    }
    if (link >= 0) NET_ESTREAM_StopVoiceTalk(link);
    // After the device went offline its userId may already belong to another device.
    if (wasOnline) NET_ECMS_StopVoiceTalkWithStmServer(userId, sessionId);
    printf("talk stop (device %s)\n", logSafe(deviceId).c_str());
}

bool waitForLink(IsupTalk& t) {
    std::unique_lock<std::mutex> lock(t.mu);
    return t.cv.wait_for(lock, std::chrono::milliseconds(LINK_WAIT_MS), [&] { return t.linked || t.ended; }) && t.linked;
}

}  // namespace

bool startTalkListen(const Config& cfg) {
    NET_EHOME_LISTEN_VOICETALK_CFG p;
    memset(&p, 0, sizeof(p));
    strcpy(p.struIPAdress.szIP, "0.0.0.0");
    p.struIPAdress.wPort = (WORD)cfg.talkPort;
    p.fnNewLinkCB = onNewLink;
    p.byLinkMode = 0;  // TCP
    g_listen = NET_ESTREAM_StartListenVoiceTalk(&p);
    if (g_listen < 0) printf("talk listen failed, error %u\n", NET_ESTREAM_GetLastError());
    return g_listen >= 0;
}

void stopTalkListen() {
    if (g_listen >= 0) NET_ESTREAM_StopListenVoiceTalk(g_listen);
    g_listen = -1;
}

void closeDeviceTalks(long userId) {
    std::vector<std::shared_ptr<IsupTalk>> mine;
    {
        std::lock_guard<std::mutex> lock(g_mu);
        for (auto& kv : g_talks) if (kv.second->userId == userId) mine.push_back(kv.second);
    }
    for (auto& t : mine) {
        {
            std::lock_guard<std::mutex> lock(t->mu);
            t->deviceGone = true;
        }
        t->close();
    }
}

size_t openTalkCount() {
    std::lock_guard<std::mutex> lock(g_mu);
    return g_talks.size();
}

bool IsupTalkBackend::readChannels(const std::string& deviceId, std::vector<TalkChannelInfo>& out, std::string& error) {
    long userId = registry_.userIdOf(deviceId);
    if (userId < 0) { error = "device not connected"; return false; }
    std::string body;
    if (!isapiRequest(userId, "GET", "/ISAPI/System/TwoWayAudio/channels", "", body, error)) return false;
    int status = statusFromBody(body);
    if (status != 200) {
        error = status == 404 ? "the recorder does not support two-way audio" : "the recorder answered " + std::to_string(status);
        return false;
    }
    if (!parseTwoWayAudioChannels(body, out)) { error = "unexpected answer to TwoWayAudio/channels"; return false; }
    return true;
}

std::shared_ptr<TalkLink> IsupTalkBackend::open(const std::string& deviceId, int channel, std::string& error) {
    long userId = registry_.userIdOf(deviceId);
    if (userId < 0) { error = "device not connected"; return nullptr; }
    NET_EHOME_VOICE_TALK_IN in;
    memset(&in, 0, sizeof(in));
    in.dwVoiceChan = (DWORD)channel;
    strncpy(in.struStreamSever.szIP, cfg_.publicIp.c_str(), sizeof(in.struStreamSever.szIP) - 1);
    in.struStreamSever.wPort = (WORD)cfg_.talkPort;
    NET_EHOME_VOICE_TALK_OUT out;
    memset(&out, 0, sizeof(out));
    if (!NET_ECMS_StartVoiceWithStmServer(userId, &in, &out)) {
        error = "the recorder refused to start talk, error " + std::to_string(NET_ECMS_GetLastError());
        return nullptr;
    }
    auto t = std::make_shared<IsupTalk>();
    t->deviceId = deviceId;
    t->userId = userId;
    t->sessionId = out.lSessionID;
    {
        std::lock_guard<std::mutex> lock(g_mu);  // registered before the push, as for live video
        g_talks[Key{deviceId, t->sessionId}] = t;
    }
    NET_EHOME_PUSHVOICE_IN pin;
    memset(&pin, 0, sizeof(pin));
    pin.dwSize = sizeof(pin);
    pin.lSessionID = t->sessionId;
    NET_EHOME_PUSHVOICE_OUT pout;
    memset(&pout, 0, sizeof(pout));
    pout.dwSize = sizeof(pout);
    printf("talk start %s channel %d (session %ld)\n", logSafe(deviceId).c_str(), channel, t->sessionId);
    if (!NET_ECMS_StartPushVoiceStream(userId, &pin, &pout)) {
        error = "the recorder refused to push talk, error " + std::to_string(NET_ECMS_GetLastError());
    } else if (!waitForLink(*t)) {
        error = "the recorder did not open its voice link (is TCP " + std::to_string(cfg_.talkPort) + " reachable?)";
    } else if (t->encodeType != SDK_G711U && t->encodeType != SDK_G711A) {
        error = std::string("the recorder talks ") + sdkCodecName(t->encodeType) + ", not G.711";
    } else {
        return t;
    }
    t->close();
    return nullptr;
}
