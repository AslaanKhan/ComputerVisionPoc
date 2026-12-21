// Live events without a recorder: the alarm parsers (EHome struct fields, ISAPI XML and JSON),
// the ring, and the /events and /events/stream routes driven by a real HTTP client.
#include <chrono>
#include <cstring>
#include <thread>
#include "check.h"
#include "events.h"
#include "events_api.h"

namespace {

const char* VMD_XML =
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
    "<EventNotificationAlert version=\"2.0\" xmlns=\"http://www.isapi.org/ver20/XMLSchema\">\n"
    "<ipAddress>192.168.3.2</ipAddress><portNo>80</portNo><protocol>HTTP</protocol>\n"
    "<channelID>3</channelID>\n<dateTime>2026-12-21T10:15:00+05:30</dateTime>\n"
    "<activePostCount>1</activePostCount>\n<eventType>VMD</eventType>\n<eventState>active</eventState>\n"
    "<eventDescription>Motion alarm</eventDescription>\n<channelName>Camera 03</channelName>\n"
    "</EventNotificationAlert>";

const char* LINE_JSON =
    "{\"ipAddress\":\"192.168.3.2\",\"channelID\":2,\"dateTime\":\"2026-12-21T10:16:00Z\","
    "\"activePostCount\":1,\"eventType\":\"linedetection\",\"eventState\":\"inactive\","
    "\"eventDescription\":\"Line crossing \\\"A\\\"\"}";

void testIsapiXml() {
    GatewayEvent e;
    CHECK(eventFromIsapiXml(VMD_XML, e));
    CHECK(e.type == "motion");
    CHECK(e.rawType == "VMD");
    CHECK(e.state == "start");
    CHECK(e.channel == 3);
    CHECK(e.deviceTime == "2026-12-21T10:15:00+05:30");
    CHECK(e.utcOffset == "+05:30");
    CHECK(e.description == "Motion alarm");
    CHECK(e.source == "isapi-xml");

    const char* tamper = "<EventNotificationAlert><dynChannelID>12</dynChannelID><eventType>shelteralarm</eventType>"
                         "<eventState>inactive</eventState></EventNotificationAlert>";
    GatewayEvent t;
    CHECK(eventFromIsapiXml(tamper, t));
    CHECK(t.type == "tamper" && t.state == "stop" && t.channel == 12);

    const char* io = "<EventNotificationAlert><inputIOPortID>2</inputIOPortID><eventType>IO</eventType>"
                     "<eventState>active</eventState></EventNotificationAlert>";
    GatewayEvent i;
    CHECK(eventFromIsapiXml(io, i));
    CHECK(i.type == "alarmInput" && i.detailJson == "\"alarmInput\":2");

    const char* disk = "<EventNotificationAlert><eventType>diskfull</eventType></EventNotificationAlert>";
    GatewayEvent d;
    CHECK(eventFromIsapiXml(disk, d));
    CHECK(d.type == "hddFull" && d.state == "pulse" && d.channel == 0);

    GatewayEvent none;
    CHECK(!eventFromIsapiXml("<ResponseStatus><statusCode>1</statusCode></ResponseStatus>", none));
    CHECK(!eventFromIsapiXml("<EventNotificationAlert></EventNotificationAlert>", none));
}

void testIsapiJson() {
    GatewayEvent e;
    CHECK(eventFromIsapiJson(LINE_JSON, e));
    CHECK(e.type == "lineCrossing");
    CHECK(e.state == "stop");
    CHECK(e.channel == 2);
    CHECK(e.utcOffset == "+00:00");
    CHECK(e.description == "Line crossing \"A\"");
    CHECK(e.source == "isapi-json");
    GatewayEvent f;
    CHECK(eventFromIsapiJson("{\"EventNotificationAlert\":{\"eventType\":\"fielddetection\",\"channelID\":5}}", f));
    CHECK(f.type == "intrusion" && f.channel == 5);
    GatewayEvent none;
    CHECK(!eventFromIsapiJson("{\"foo\":1}", none));
}

void testRawAlarms() {
    RawAlarm motion;
    motion.deviceId = "J13218363";
    motion.time = "2026-12-21 10:15:00";
    motion.type = 8;
    motion.action = 0;
    motion.videoChannel = 4;
    motion.tzHours = 5;
    motion.tzMinutes = 30;
    GatewayEvent e;
    CHECK(eventFromRawAlarm(motion, e));
    CHECK(e.type == "motion" && e.state == "start" && e.channel == 4 && e.deviceId == "J13218363");
    CHECK(e.utcOffset == "+05:30" && e.rawType == "ehome:8" && e.source == "ehome");

    RawAlarm lost = motion;
    lost.type = 5;
    lost.action = 1;
    GatewayEvent l;
    eventFromRawAlarm(lost, l);
    CHECK(l.type == "videoLoss" && l.state == "stop" && l.channel == 4);

    RawAlarm full;
    full.type = 0;
    full.diskNumber = 2;
    GatewayEvent f;
    eventFromRawAlarm(full, f);
    CHECK(f.type == "hddFull" && f.detailJson == "\"disk\":2" && f.channel == 0 && f.utcOffset.empty());

    RawAlarm hd;  // disk status change: 4 TB disk 1 abnormal
    hd.type = 702;
    unsigned volume = 4000000;
    memcpy(hd.status, &volume, 4);
    hd.status[4] = 1;
    hd.status[6] = 2;
    GatewayEvent h;
    eventFromRawAlarm(hd, h);
    CHECK(h.type == "hddStatus" && h.state == "pulse");
    CHECK(h.detailJson == "\"disk\":1,\"capacityMB\":4000000,\"status\":2,\"statusText\":\"abnormal\"");

    RawAlarm health;  // periodic device status: CPU 37 %, chassis 45 C
    health.type = 703;
    unsigned total = 2048000, used = 1024000;
    memcpy(health.status, &total, 4);
    memcpy(health.status + 4, &used, 4);
    health.status[8] = 37;
    health.status[9] = 45;
    health.status[10] = 40;
    GatewayEvent d;
    eventFromRawAlarm(health, d);
    CHECK(d.type == "deviceHealth");
    CHECK(d.detailJson.find("\"cpuPercent\":37,\"chassisTempC\":45,\"backplaneTempC\":40") != std::string::npos);

    RawAlarm chan;  // channel 7 online, signal, recording
    chan.type = 701;
    chan.status[0] = 7;
    chan.status[2] = 0x0f;
    GatewayEvent c;
    eventFromRawAlarm(chan, c);
    CHECK(c.channel == 7 && c.detailJson.find("\"recording\":true") != std::string::npos);

    RawAlarm odd;
    odd.type = 4242;
    GatewayEvent o;
    eventFromRawAlarm(odd, o);
    CHECK(o.type == "other" && o.rawType == "ehome:4242");
}

void testOffsetsAndJson() {
    CHECK(formatUtcOffset(5, 30) == "+05:30");
    CHECK(formatUtcOffset(0xfb, 0) == "-05:00");    // -5 as a signed byte
    CHECK(formatUtcOffset(0xfd, 0xe2) == "-03:30");  // -3, -30
    CHECK(formatUtcOffset(0xff, 0) == "");
    CHECK(formatUtcOffset(0, 0xff) == "");
    CHECK(typeFromIsapi("VmD") == "motion");
    CHECK(typeFromIsapi("somethingNew") == "other");

    GatewayEvent e;
    e.seq = 7;
    e.receivedAt = 1700000000000LL;
    e.deviceId = "dev\"1";
    e.type = "motion";
    e.state = "start";
    e.channel = 1;
    e.description = "line\nbreak";
    e.detailJson = "\"disk\":2";
    std::string j = eventJson(e);
    CHECK(j.find("\"seq\":7,") != std::string::npos);
    CHECK(j.find("\"deviceId\":\"dev\\\"1\"") != std::string::npos);
    CHECK(j.find("\"description\":\"line break\"") != std::string::npos);
    CHECK(j.find("\"detail\":{\"disk\":2}}") != std::string::npos);
    CHECK(j.find("serial") == std::string::npos);
}

GatewayEvent ev(const char* device, const char* type) {
    GatewayEvent e;
    e.deviceId = device;
    e.type = type;
    e.state = "start";
    return e;
}

void testRing() {
    EventRing ring(3);
    uint64_t latest = 0;
    bool missed = true;
    CHECK(ring.after(0, 10, "", latest, missed).empty() && latest == 0 && !missed);
    for (int i = 0; i < 5; i++) ring.push(ev(i % 2 ? "B" : "A", "motion"));
    auto all = ring.after(0, 10, "", latest, missed);
    CHECK(all.size() == 3 && all[0].seq == 3 && all[2].seq == 5 && latest == 5 && missed);
    CHECK(all[0].receivedAt > 0);
    auto fromB = ring.after(0, 10, "B", latest, missed);
    CHECK(fromB.size() == 1 && fromB[0].seq == 4);
    auto tail = ring.after(4, 10, "", latest, missed);
    CHECK(tail.size() == 1 && tail[0].seq == 5 && !missed);
    CHECK(ring.after(2, 1, "", latest, missed).size() == 1 && !missed);
    CHECK(!ring.waitAfter(5, 10));
    std::thread later([&] { std::this_thread::sleep_for(std::chrono::milliseconds(50)); ring.push(ev("A", "tamper")); });
    CHECK(ring.waitAfter(5, 2000));
    later.join();
    ring.stop();
    CHECK(!ring.waitAfter(0, 10) && ring.stopped());
}

struct ApiServer {
    httplib::Server srv;
    std::thread thread;
    int port = 0;
    ApiServer(EventRing& ring, bool enabled, size_t maxStreams = 4) {
        EventApiOptions o;
        o.enabled = enabled;
        o.maxStreams = maxStreams;
        o.keepAliveMs = 1000;
        registerEventRoutes(srv, ring, o);
        port = srv.bind_to_any_port("127.0.0.1");
        thread = std::thread([this] { srv.listen_after_bind(); });
        srv.wait_until_ready();
    }
    ~ApiServer() { srv.stop(); thread.join(); }
};

void testPollApi() {
    EventRing ring(100);
    ApiServer api(ring, true);
    httplib::Client cli("127.0.0.1", api.port);
    auto empty = cli.Get("/events");
    CHECK(empty && empty->status == 200 && empty->body == "{\"events\":[],\"latest\":0,\"next\":0,\"missed\":false}");
    ring.push(ev("A", "motion"));
    ring.push(ev("B", "videoLoss"));
    ring.push(ev("A", "tamper"));
    auto r = cli.Get("/events?since=1");
    CHECK(r && r->status == 200);
    CHECK(r->body.find("\"seq\":2") != std::string::npos && r->body.find("\"seq\":3") != std::string::npos);
    CHECK(r->body.find("\"seq\":1,") == std::string::npos);
    CHECK(r->body.find("\"latest\":3,\"next\":3") != std::string::npos);
    auto page = cli.Get("/events?since=0&limit=2");
    CHECK(page && page->body.find("\"next\":2") != std::string::npos);
    auto onlyA = cli.Get("/events?device=A");
    CHECK(onlyA && onlyA->body.find("videoLoss") == std::string::npos && onlyA->body.find("tamper") != std::string::npos);
    auto bad = cli.Get("/events?since=abc");
    CHECK(bad && bad->status == 400);
    auto badDevice = cli.Get("/events?device=a%20b");
    CHECK(badDevice && badDevice->status == 400);
}

void testStreamApi() {
    EventRing ring(100);
    ring.push(ev("A", "motion"));  // before the stream: only sent with ?since=
    ApiServer api(ring, true);
    std::thread pusher([&] {
        std::this_thread::sleep_for(std::chrono::milliseconds(300));
        ring.push(ev("B", "videoLoss"));
        ring.push(ev("A", "hddError"));
    });
    httplib::Client cli("127.0.0.1", api.port);
    cli.set_read_timeout(5, 0);
    std::string got;
    auto res = cli.Get("/events/stream", [&](const char* data, size_t n) {
        got.append(data, n);
        return got.find("hddError") == std::string::npos;  // stop once both arrived
    });
    pusher.join();
    CHECK(got.find("retry: 3000") != std::string::npos);
    CHECK(got.find("id: 2\nevent: alarm\ndata: {\"seq\":2,") != std::string::npos);
    CHECK(got.find("id: 3\n") != std::string::npos);
    CHECK(got.find("\"seq\":1,") == std::string::npos);

    // Replay from the start with Last-Event-ID.
    std::string replay;
    httplib::Headers h = {{"Last-Event-ID", "0"}};
    cli.Get("/events/stream", h, [&](const char* data, size_t n) {
        replay.append(data, n);
        return replay.find("\"seq\":3,") == std::string::npos;
    });
    CHECK(replay.find("\"seq\":1,") != std::string::npos && replay.find("\"seq\":3,") != std::string::npos);
}

void testStreamCapAndDisabled() {
    EventRing ring(10);
    ApiServer off(ring, false);
    httplib::Client cli("127.0.0.1", off.port);
    auto a = cli.Get("/events");
    auto b = cli.Get("/events/stream");
    CHECK(a && a->status == 503 && b && b->status == 503);

    EventRing ring2(10);
    ApiServer on(ring2, true, 1);
    std::atomic<bool> firstOpen{false};
    std::thread holder([&] {
        httplib::Client c("127.0.0.1", on.port);
        c.Get("/events/stream", [&](const char*, size_t) {
            firstOpen = true;
            return !ring2.stopped();
        });
    });
    for (int i = 0; i < 100 && !firstOpen; i++) std::this_thread::sleep_for(std::chrono::milliseconds(20));
    httplib::Client c2("127.0.0.1", on.port);
    auto second = c2.Get("/events/stream");
    CHECK(firstOpen && second && second->status == 429);
    ring2.stop();  // ends the first stream
    holder.join();
}

}  // namespace

int main() {
    testIsapiXml();
    testIsapiJson();
    testRawAlarms();
    testOffsetsAndJson();
    testRing();
    testPollApi();
    testStreamApi();
    testStreamCapAndDisabled();
    return finish("events_test");
}
