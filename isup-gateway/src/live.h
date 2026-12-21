// Live video: the device uploads its stream to our stream listener (SMS); each HTTP
// viewer gets one session whose bytes (MPEG-PS) are queued for it.
#pragma once
#include <condition_variable>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include "config.h"

struct LiveSession {
    std::string deviceId;
    std::mutex mu;
    std::condition_variable cv;
    std::deque<std::string> chunks;
    size_t queued = 0;          // bytes waiting
    bool linked = false;        // the device connected its upload
    bool closed = false;        // stream ended or was stopped
    bool deviceGone = false;    // the device went offline (its userId may be reused)
    long userId = -1;
    long sessionId = -1;        // the device's id for this stream
    long linkHandle = -1;       // SMS handle for the upload
};

// Starts the stream listener. Returns false on failure.
bool startSms(const Config& cfg);
void stopSms();

// Asks the device to upload one channel (streamType 0 main, 1 sub). Returns null and
// sets `error` when the device refuses.
std::shared_ptr<LiveSession> openLive(const Config& cfg, const std::string& deviceId, long userId,
                                      int channel, int streamType, std::string& error);
void closeLive(const std::shared_ptr<LiveSession>& s);
// Ends every stream of a device that went offline (viewers and snapshot pumps see the end).
void closeDeviceSessions(long userId);
size_t openSessionCount();

// Waits up to `waitMs` for data. Returns false once the stream is over.
bool takeChunk(const std::shared_ptr<LiveSession>& s, std::string& out, int waitMs);
