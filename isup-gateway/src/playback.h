// Playback of recordings kept on the device: the CMS asks the device to play one channel
// from a time (device clock), the device uploads MPEG-PS to our playback listener, and one
// HTTP viewer reads it. Seeking is a new session at the new time.
#pragma once
#include <condition_variable>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include "config.h"

// A time on the device's own clock (what its on-screen clock shows).
struct DeviceTime {
    int year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0;
};

struct PlaybackSession {
    std::string deviceId;
    std::mutex mu;
    std::condition_variable cv;
    std::deque<std::string> chunks;
    size_t queued = 0;          // bytes waiting
    size_t dropped = 0;         // bytes dropped because the viewer fell too far behind
    bool linked = false;        // the device connected its upload
    bool ended = false;         // the device finished, or the session was stopped
    bool stopped = false;       // stopPlayback already ran
    bool deviceGone = false;    // the device went offline (its userId may be reused)
    bool devicePaused = false;  // we paused the device's upload because the viewer is behind
    bool pauseRefused = false;  // the device refused a pause; not asked again
    int channel = 0;
    int typesSeen = 0;          // data types logged so far (the first few, for diagnosis)
    long userId = -1;
    long sessionId = -1;        // the device's id for this playback
    long linkHandle = -1;       // playback-listener handle for the upload
};

// Parses "YYYYMMDDTHHMMSS" (device clock). Returns false for anything else or an impossible date.
bool parseDeviceTime(const std::string& text, DeviceTime& out);
// Seconds from a to b, both on the device clock (calendar arithmetic, no time zone).
long long secondsBetween(const DeviceTime& a, const DeviceTime& b);

// Starts the playback listener (after NET_ESTREAM_Init, i.e. after startSms). False on failure.
bool startPlaybackListen(const Config& cfg);
void stopPlaybackListen();

// Asks the device to play `channel` from `start` to `end`. Returns null and sets `error` (and
// `status`, an HTTP status) when it cannot. Opens are serialised until the device links, so
// links always match; a newer request for the same device and channel makes a waiting one give up.
std::shared_ptr<PlaybackSession> openPlayback(const Config& cfg, const std::string& deviceId, long userId,
                                              int channel, const DeviceTime& start, const DeviceTime& end,
                                              size_t maxSessions, std::string& error, int& status);
void stopPlayback(const std::shared_ptr<PlaybackSession>& s);
// Ends every playback of a device that went offline.
void closeDevicePlaybacks(long userId);
size_t openPlaybackCount();

// Waits up to `waitMs` for data. Returns false once the playback is over and drained. Runs on
// the viewer's thread, which also pauses and resumes the device's upload to match the viewer.
bool takePlaybackChunk(const std::shared_ptr<PlaybackSession>& s, std::string& out, int waitMs);
