// HTTP side of live events: a poll endpoint over the ring and a Server-Sent Events stream.
//   GET /events?since=<seq>&limit=<n>&device=<id>   {"events":[...],"latest":N,"missed":bool}
//   GET /events/stream?since=<seq>&device=<id>      text/event-stream, one "alarm" event each
// No SDK here: tests/events_test.cpp drives these routes with a fake ring and a real client.
#pragma once
#include <atomic>
#include "httplib.h"
#include "events.h"

struct EventApiOptions {
    bool enabled = false;              // false: both routes answer 503 (ISUP_ALARM_ENABLE=0)
    size_t maxStreams = 8;             // concurrent SSE clients; each holds an API thread
    int keepAliveMs = 15000;           // a comment line this often keeps proxies from timing out
    const std::atomic<bool>* stop = nullptr;  // gateway shutting down
};

void registerEventRoutes(httplib::Server& srv, EventRing& ring, const EventApiOptions& opts);
