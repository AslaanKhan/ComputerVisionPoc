// Log hygiene for strings a device (or anyone on the internet) chose, mirroring NVR Viewer's
// cpplus/log-limit.js: printable ASCII only, cut short, and lines that anyone can trigger
// before proving a key are written at most once a minute per key, with a count of the rest.
// Keys, tokens, passwords and session keys are never passed to any of this: they are not logged.
#pragma once
#include <chrono>
#include <cstddef>
#include <map>
#include <mutex>
#include <string>

const size_t LOG_ID_CHARS = 32;            // device IDs, serials, event types
const size_t LOG_ADDRESS_CHARS = 46;       // longest textual IPv6 address
const long long LOG_EVERY_S = 60;          // one line per key per minute
const size_t LOG_MAX_KEYS = 1024;          // keys remembered; the least recently seen goes first
const unsigned LOG_MAX_LINES_PER_MIN = 30; // all keys together, so rotating IDs cannot flood

// Printable ASCII (0x20-0x7e) kept, every other byte becomes '?'; longer than `max` is cut
// to `max` characters followed by "...".
inline std::string logSafe(const std::string& s, size_t max = LOG_ID_CHARS) {
    std::string out;
    size_t n = s.size() < max ? s.size() : max;
    out.reserve(n + 3);
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)s[i];
        out += (c >= 0x20 && c <= 0x7e) ? (char)c : '?';
    }
    if (s.size() > max) out += "...";
    return out;
}

// Decides whether a log line may be written now. allow(key, nowS, suppressed) is true at most
// once per everyS per key, and at most maxLinesPerWindow times per everyS over all keys; when
// true, `suppressed` is how many lines for that key were held back since its last line.
// Memory is bounded: at most maxKeys keys, the least recently seen is forgotten first.
// nowS is a monotonic clock in seconds (the caller passes it so tests can move time).
class LogLimiter {
public:
    explicit LogLimiter(long long everyS = LOG_EVERY_S, size_t maxKeys = LOG_MAX_KEYS,
                        unsigned maxLinesPerWindow = LOG_MAX_LINES_PER_MIN)
        : everyS_(everyS), maxKeys_(maxKeys), maxLines_(maxLinesPerWindow) {}

    bool allow(const std::string& key, long long nowS, unsigned long& suppressed) {
        std::lock_guard<std::mutex> lock(mu_);
        if (nowS - windowStart_ >= everyS_) { windowStart_ = nowS; linesInWindow_ = 0; }
        auto it = entries_.find(key);
        if (it == entries_.end()) {
            if (entries_.size() >= maxKeys_) evictLeastRecent();
            it = entries_.emplace(key, Entry{}).first;
        }
        Entry& e = it->second;
        e.lastSeen = nowS;
        bool keyReady = !e.printed || nowS - e.lastPrinted >= everyS_;
        if (keyReady && linesInWindow_ < maxLines_) {
            suppressed = e.suppressed;
            e.suppressed = 0;
            e.printed = true;
            e.lastPrinted = nowS;
            linesInWindow_++;
            return true;
        }
        e.suppressed++;
        return false;
    }

    size_t size() const {
        std::lock_guard<std::mutex> lock(mu_);
        return entries_.size();
    }

private:
    struct Entry {
        bool printed = false;
        long long lastPrinted = 0;
        long long lastSeen = 0;
        unsigned long suppressed = 0;
    };

    void evictLeastRecent() {
        auto oldest = entries_.begin();
        for (auto it = entries_.begin(); it != entries_.end(); ++it) {
            if (it->second.lastSeen < oldest->second.lastSeen) oldest = it;
        }
        if (oldest != entries_.end()) entries_.erase(oldest);
    }

    long long everyS_;
    size_t maxKeys_;
    unsigned maxLines_;
    mutable std::mutex mu_;
    std::map<std::string, Entry> entries_;
    long long windowStart_ = 0;
    unsigned linesInWindow_ = 0;
};

// Seconds on a monotonic clock, for LogLimiter::allow.
inline long long logClockS() {
    using namespace std::chrono;
    return duration_cast<seconds>(steady_clock::now().time_since_epoch()).count();
}

// " (N more suppressed)" when N > 0, else "".
inline std::string suppressedNote(unsigned long n) {
    return n ? " (" + std::to_string(n) + " more suppressed)" : "";
}
