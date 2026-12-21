#include "events_api.h"
#include <memory>
#include <regex>

namespace {

const size_t MAX_POLL_EVENTS = 500;
const size_t STREAM_BATCH = 100;
const int STREAM_WAIT_MS = 1000;

void sendJsonError(httplib::Response& res, int status, const std::string& msg) {
    res.status = status;
    res.set_content("{\"error\":" + jsonString(msg) + "}", "application/json");
}

// A sequence number from a query value; false for anything but plain digits.
bool parseSeq(const std::string& text, uint64_t& out) {
    if (text.empty() || text.size() > 19) return false;
    for (char c : text) if (c < '0' || c > '9') return false;
    out = std::stoull(text);
    return true;
}

bool validDevice(const std::string& id) {
    static const std::regex re("[A-Za-z0-9_-]{0,64}");
    return std::regex_match(id, re);
}

void handlePoll(EventRing& ring, const httplib::Request& req, httplib::Response& res) {
    uint64_t since = 0;
    if (req.has_param("since") && !parseSeq(req.get_param_value("since"), since)) {
        return sendJsonError(res, 400, "since must be a sequence number");
    }
    uint64_t limitValue = MAX_POLL_EVENTS;
    if (req.has_param("limit") && (!parseSeq(req.get_param_value("limit"), limitValue) || limitValue == 0)) {
        return sendJsonError(res, 400, "limit must be 1 or more");
    }
    std::string device = req.get_param_value("device");
    if (!validDevice(device)) return sendJsonError(res, 400, "bad device id");
    uint64_t latest = 0;
    bool missed = false;
    size_t limit = (size_t)std::min<uint64_t>(limitValue, MAX_POLL_EVENTS);
    auto events = ring.after(since, limit, device, latest, missed);
    std::string body = "{\"events\":[";
    for (size_t i = 0; i < events.size(); i++) body += (i ? "," : "") + eventJson(events[i]);
    // "next" is what to send as ?since= next time: the last event returned when the page was
    // full (more may follow), else everything up to "latest" has been seen.
    uint64_t next = events.size() == limit ? events.back().seq : std::max(since, latest);
    body += "],\"latest\":" + std::to_string(latest) + ",\"next\":" + std::to_string(next) +
            ",\"missed\":" + (missed ? "true" : "false") + "}";
    res.set_header("Cache-Control", "no-store");
    res.set_content(body, "application/json");
}

struct StreamState {
    uint64_t cursor = 0;
    int idleMs = 0;
    bool sentHello = false;
    std::string device;
};

// Writes the next batch (or a keep-alive). False when the client is gone or the gateway stops.
bool streamStep(EventRing& ring, const EventApiOptions& opts, StreamState& st, httplib::DataSink& sink) {
    if (!st.sentHello) {
        st.sentHello = true;
        std::string hello = "retry: 3000\n: events from seq " + std::to_string(st.cursor + 1) + "\n\n";
        return sink.write(hello.data(), hello.size());
    }
    if ((opts.stop && *opts.stop) || ring.stopped()) return false;
    uint64_t latest = 0;
    bool missed = false;
    auto events = ring.after(st.cursor, STREAM_BATCH, st.device, latest, missed);
    if (events.empty()) {
        st.cursor = std::max(st.cursor, latest);  // nothing up to latest matched the filter
        if (ring.waitAfter(st.cursor, STREAM_WAIT_MS)) return sink.is_writable();
        st.idleMs += STREAM_WAIT_MS;
        if (st.idleMs < opts.keepAliveMs) return sink.is_writable();
        st.idleMs = 0;
        static const std::string ping = ": keepalive\n\n";
        return sink.write(ping.data(), ping.size());
    }
    std::string out;
    if (missed) out += "event: missed\ndata: {\"after\":" + std::to_string(st.cursor) + "}\n\n";
    for (const auto& e : events) {
        out += "id: " + std::to_string(e.seq) + "\nevent: alarm\ndata: " + eventJson(e) + "\n\n";
        st.cursor = e.seq;
    }
    st.idleMs = 0;
    return sink.write(out.data(), out.size());
}

void handleStream(EventRing& ring, const EventApiOptions& opts, std::shared_ptr<std::atomic<size_t>> streams,
                  const httplib::Request& req, httplib::Response& res) {
    auto st = std::make_shared<StreamState>();
    // Start: ?since=, else Last-Event-ID (EventSource reconnects), else only new events.
    std::string since = req.has_param("since") ? req.get_param_value("since") : req.get_header_value("Last-Event-ID");
    st->cursor = ring.latest();
    if (!since.empty() && !parseSeq(since, st->cursor)) return sendJsonError(res, 400, "since must be a sequence number");
    st->device = req.get_param_value("device");
    if (!validDevice(st->device)) return sendJsonError(res, 400, "bad device id");
    if (streams->fetch_add(1) >= opts.maxStreams) {
        streams->fetch_sub(1);
        return sendJsonError(res, 429, "too many event streams");
    }
    res.set_header("Cache-Control", "no-store");
    res.set_header("X-Accel-Buffering", "no");
    res.set_chunked_content_provider(
        "text/event-stream",
        [&ring, opts, st](size_t, httplib::DataSink& sink) {
            if (!streamStep(ring, opts, *st, sink)) sink.done();
            return true;
        },
        [streams](bool) { streams->fetch_sub(1); });
}

}  // namespace

void registerEventRoutes(httplib::Server& srv, EventRing& ring, const EventApiOptions& opts) {
    srv.Get("/events", [&ring, opts](const httplib::Request& req, httplib::Response& res) {
        if (!opts.enabled) return sendJsonError(res, 503, "events are off on this gateway (ISUP_ALARM_ENABLE)");
        handlePoll(ring, req, res);
    });
    auto streams = std::make_shared<std::atomic<size_t>>(0);  // open SSE clients of this server
    srv.Get("/events/stream", [&ring, opts, streams](const httplib::Request& req, httplib::Response& res) {
        if (!opts.enabled) return sendJsonError(res, 503, "events are off on this gateway (ISUP_ALARM_ENABLE)");
        handleStream(ring, opts, streams, req, res);
    });
}
