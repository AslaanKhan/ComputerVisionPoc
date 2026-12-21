// ISUP gateway: lets Hikvision devices that dial out over ISUP 5.0 (from any network)
// be used by NVR Viewer. Devices register on the CMS port and upload video to the SMS
// port; NVR Viewer talks to this process over a small internal HTTP API:
//   GET  /health
//   GET  /devices                         registered devices (JSON)
//   ANY  /isapi/<deviceId>/ISAPI/...      ISAPI request tunnelled to the device
//   GET  /live/<deviceId>/<streamId>      live MPEG-PS ("101" = camera 1 main, "102" sub)
//   GET  /snapshot/<deviceId>/<streamId>  JPEG decoded from the live stream
//   GET  /playback/<deviceId>/<channel>?start=&end=   a recording, MPEG-PS (times on the
//                                          device clock, YYYYMMDDTHHMMSS); seek = new request
// ISAPI picture requests are answered from /snapshot: sending them to the device makes
// it drop its ISUP session (seen on DS-7632NI-K2, firmware V4.31.105).
#include <atomic>
#include <csignal>
#include <cstdio>
#include <cstring>
#include <memory>
#include <regex>
#include <thread>
#include "httplib.h"
#include "HCISUPPublic.h"
#include "HCISUPCMS.h"
#include "config.h"
#include "live.h"
#include "playback.h"
#include "registry.h"
#include "snapshot.h"

namespace {

const size_t ISAPI_OUT_BYTES = 4 * 1024 * 1024;
const DWORD ISAPI_TIMEOUT_MS = 10000;
const int LINK_WAIT_MS = 15000;     // device must start uploading within this
const int CHUNK_WAIT_MS = 1000;
const int IDLE_LIMIT_MS = 20000;    // no video for this long ends the response
// Each live viewer holds an API thread; keep a margin so /devices and ISAPI always get one.
const size_t MAX_LIVE_SESSIONS = 48;
// Recordings come over the recorder's uplink next to live video; a few at a time is plenty.
const size_t MAX_PLAYBACK_SESSIONS = 8;
const long long MAX_PLAYBACK_SPAN_S = 24 * 3600;
const int PLAYBACK_IDLE_LIMIT_MS = 30000;  // the device may pause between recorded files
const size_t MAX_KEYED_DEVICES = 1024;
const size_t MAX_KEYS_BODY = 128 * 1024;  // 1024 lines of up to 98 bytes
const size_t API_THREADS = 96;
const char* DEVICE_RE = "([A-Za-z0-9_-]{1,64})";

std::atomic<bool> g_stop{false};
std::atomic<bool> g_playbackReady{false};
httplib::Server* g_server = nullptr;

std::string jsonEscape(const std::string& s) {
    std::string out;
    for (char c : s) {
        if (c == '"' || c == '\\') { out += '\\'; out += c; }
        else if ((unsigned char)c < 0x20) out += ' ';
        else out += c;
    }
    return out;
}

void sendError(httplib::Response& res, int status, const std::string& msg) {
    res.status = status;
    res.set_content("{\"error\":\"" + jsonEscape(msg) + "\"}", "application/json");
}

// Maps the device's ISAPI ResponseStatus (always sent in a success reply) to an HTTP
// status, so callers can treat the tunnel like a direct ISAPI connection.
int statusFromBody(const std::string& body) {
    if (body.find("<ResponseStatus") == std::string::npos) return 200;
    size_t at = body.find("<statusCode>");
    if (at == std::string::npos) return 200;
    int code = std::atoi(body.c_str() + at + 12);
    switch (code) {
        case 0: case 1: case 7: return 200;            // OK, or OK and rebooting
        case 2: return 429;                             // device busy
        case 3: return 500;                             // device error
        case 4:                                         // invalid operation
            return body.find("notSupport") != std::string::npos ? 404 : 403;
        case 5: case 6: return 400;                     // invalid XML
        default: return 502;
    }
}

bool tokenMatches(const std::string& given, const std::string& want) {
    if (want.empty() || given.size() != want.size()) return false;
    unsigned char diff = 0;
    for (size_t i = 0; i < want.size(); i++) diff |= (unsigned char)(given[i] ^ want[i]);
    return diff == 0;
}

std::string devicesJson(const Registry& registry) {
    std::string out = "[";
    for (const auto& d : registry.list()) {
        if (out.size() > 1) out += ",";
        out += "{\"deviceId\":\"" + jsonEscape(d.deviceId) + "\",\"remoteIp\":\"" + jsonEscape(d.remoteIp) +
               "\",\"onlineSince\":" + std::to_string(d.onlineSince) + "}";
    }
    return out + "]";
}

// Only plain ISAPI paths: no spaces or line breaks that could change the request line.
bool safeIsapiPath(const std::string& p) {
    if (p.rfind("/ISAPI/", 0) != 0 || p.size() > 1024) return false;
    for (char c : p) if (c == ' ' || c == '\r' || c == '\n' || (unsigned char)c < 0x20) return false;
    return true;
}

void sendSnapshot(const Config& cfg, const std::string& deviceId, long userId, int streamId,
                  httplib::Response& res) {
    if (streamId / 100 < 1 || streamId % 100 < 1 || streamId % 100 > 3) return sendError(res, 400, "bad stream id");
    std::string jpeg, error;
    if (!getSnapshot(cfg, deviceId, userId, streamId, jpeg, error)) return sendError(res, 504, error);
    res.set_header("Cache-Control", "no-store");
    res.set_content(jpeg, "image/jpeg");
}

void handleIsapi(const Config& cfg, const Registry& registry, const httplib::Request& req, httplib::Response& res) {
    long userId = registry.userIdOf(req.matches[1]);
    if (userId < 0) return sendError(res, 503, "device not connected");
    std::string path = "/" + std::string(req.matches[2]);
    std::string query;
    for (const auto& kv : req.params) {
        query += (query.empty() ? "?" : "&") + httplib::detail::encode_query_param(kv.first) + "=" +
                 httplib::detail::encode_query_param(kv.second);
    }
    if (!safeIsapiPath(path + query)) return sendError(res, 400, "bad ISAPI path");

    static const std::regex picture("^/ISAPI/(Streaming|ContentMgmt/StreamingProxy)/channels/([0-9]{3,4})/picture$");
    std::smatch pm;
    if (req.method == "GET" && std::regex_match(path, pm, picture)) {
        return sendSnapshot(cfg, req.matches[1], userId, std::stoi(pm[2]), res);
    }

    std::string line = req.method + " " + path + query;
    std::unique_ptr<char[]> out(new char[ISAPI_OUT_BYTES]());
    NET_EHOME_PTXML_PARAM p;
    memset(&p, 0, sizeof(p));
    p.pRequestUrl = (void*)line.c_str();
    p.dwRequestUrlLen = (DWORD)line.size();
    if (!req.body.empty()) {
        p.pInBuffer = (void*)req.body.data();
        p.dwInSize = (DWORD)req.body.size();
    }
    p.pOutBuffer = out.get();
    p.dwOutSize = (DWORD)ISAPI_OUT_BYTES;
    p.dwRecvTimeOut = ISAPI_TIMEOUT_MS;
    if (!NET_ECMS_ISAPIPassThrough(userId, &p)) {
        return sendError(res, 502, "device request failed, error " + std::to_string(NET_ECMS_GetLastError()));
    }
    // Some SDK builds leave dwReturnedXMLLen at 0 for text answers; measure the buffer then.
    size_t n = p.dwReturnedXMLLen ? p.dwReturnedXMLLen : strnlen(out.get(), ISAPI_OUT_BYTES);
    if (n > ISAPI_OUT_BYTES) n = ISAPI_OUT_BYTES;
    std::string body(out.get(), n);
    res.status = statusFromBody(body);
    res.set_content(body, "application/xml");
}

void handleLive(const Config& cfg, const Registry& registry, const httplib::Request& req,
                httplib::Response& res) {
    long userId = registry.userIdOf(req.matches[1]);
    if (userId < 0) return sendError(res, 503, "device not connected");
    int streamId = std::stoi(req.matches[2]);
    int channel = streamId / 100, streamType = streamId % 100 - 1;
    if (channel < 1 || streamType < 0 || streamType > 2) return sendError(res, 400, "bad stream id");

    std::string error;
    // ffmpeg asks for "Range: bytes=0-"; httplib would answer a stream of unknown length
    // with 416. A live stream has no ranges, so drop them (httplib's Request is non-const).
    const_cast<httplib::Request&>(req).ranges.clear();
    res.status = 200;
    if (openSessionCount() >= MAX_LIVE_SESSIONS) return sendError(res, 429, "too many live streams");
    auto s = openLive(cfg, req.matches[1], userId, channel, streamType, error);
    if (!s) return sendError(res, 502, error);
    printf("live start %s/%d (session %ld)\n", std::string(req.matches[1]).c_str(), streamId, s->sessionId);

    auto idleMs = std::make_shared<int>(0);
    res.set_chunked_content_provider(
        "video/mp2p",
        [s, idleMs](size_t, httplib::DataSink& sink) {
            std::string chunk;
            if (!takeChunk(s, chunk, CHUNK_WAIT_MS) || g_stop) { sink.done(); return true; }
            if (chunk.empty()) {
                *idleMs += CHUNK_WAIT_MS;
                int limit = s->linked ? IDLE_LIMIT_MS : LINK_WAIT_MS;
                if (*idleMs >= limit) { sink.done(); return true; }
                return sink.is_writable();
            }
            *idleMs = 0;
            return sink.write(chunk.data(), chunk.size());
        },
        [s](bool) {
            closeLive(s);
            printf("live stop (session %ld)\n", s->sessionId);
        });
}

void handlePlayback(const Config& cfg, const Registry& registry, const httplib::Request& req,
                    httplib::Response& res) {
    if (!g_playbackReady) return sendError(res, 503, "playback is not available on this gateway");
    long userId = registry.userIdOf(req.matches[1]);
    if (userId < 0) return sendError(res, 503, "device not connected");
    int channel = std::stoi(req.matches[2]);
    DeviceTime start, end;
    if (channel < 1 || !parseDeviceTime(req.get_param_value("start"), start) ||
        !parseDeviceTime(req.get_param_value("end"), end)) {
        return sendError(res, 400, "need channel, start and end (YYYYMMDDTHHMMSS, device clock)");
    }
    long long span = secondsBetween(start, end);
    if (span <= 0 || span > MAX_PLAYBACK_SPAN_S) return sendError(res, 400, "end must be after start, within a day");
    const_cast<httplib::Request&>(req).ranges.clear();  // see handleLive
    std::string error;
    int status = 502;
    auto s = openPlayback(cfg, req.matches[1], userId, channel, start, end, MAX_PLAYBACK_SESSIONS, error, status);
    if (!s) return sendError(res, status, error);
    res.status = 200;
    printf("playback start %s/%d %s (session %ld)\n", std::string(req.matches[1]).c_str(), channel,
           req.get_param_value("start").c_str(), s->sessionId);

    auto idleMs = std::make_shared<int>(0);
    res.set_chunked_content_provider(
        "video/mp2p",
        [s, idleMs](size_t, httplib::DataSink& sink) {
            std::string chunk;
            if (!takePlaybackChunk(s, chunk, CHUNK_WAIT_MS) || g_stop) { sink.done(); return true; }
            if (chunk.empty()) {
                *idleMs += CHUNK_WAIT_MS;
                if (*idleMs >= PLAYBACK_IDLE_LIMIT_MS) { sink.done(); return true; }
                return sink.is_writable();
            }
            *idleMs = 0;
            return sink.write(chunk.data(), chunk.size());
        },
        [s](bool) {
            stopPlayback(s);
            printf("playback stop (session %ld, %zu bytes dropped)\n", s->sessionId, s->dropped);
        });
}

// A key line is "<deviceId>\t<key>": the id as in DEVICE_RE, the key 8-32 visible ASCII characters.
bool validKeyLine(const std::string& id, const std::string& key) {
    static const std::regex idRe("[A-Za-z0-9_-]{1,64}");
    if (!std::regex_match(id, idRe) || key.size() < 8 || key.size() > 32) return false;
    for (unsigned char c : key) if (c < 0x21 || c > 0x7e) return false;
    return true;
}

// Replaces every recorder's own ISUP key with the list NVR Viewer sends. Keys are never logged.
void handleKeys(KeyStore& keys, const httplib::Request& req, httplib::Response& res) {
    if (req.body.size() > MAX_KEYS_BODY) return sendError(res, 413, "too many keys");
    std::map<std::string, std::string> next;
    size_t start = 0, lineNo = 0;
    while (start < req.body.size()) {
        size_t end = req.body.find('\n', start);
        if (end == std::string::npos) end = req.body.size();
        std::string line = req.body.substr(start, end - start);
        start = end + 1;
        lineNo += 1;
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (line.empty()) continue;
        size_t tab = line.find('\t');
        std::string id = tab == std::string::npos ? line : line.substr(0, tab);
        std::string key = tab == std::string::npos ? "" : line.substr(tab + 1);
        if (!validKeyLine(id, key)) return sendError(res, 400, "line " + std::to_string(lineNo) + " is not <deviceId><TAB><key of 8-32 characters>");
        next[id] = key;
        if (next.size() > MAX_KEYED_DEVICES) return sendError(res, 413, "too many keys");
    }
    size_t count = next.size();
    keys.replace(std::move(next));
    res.set_content("{\"devices\":" + std::to_string(count) + "}", "application/json");
}

void routes(httplib::Server& srv, const Config& cfg, Registry& registry, KeyStore& keys) {
    srv.set_pre_routing_handler([&cfg](const httplib::Request& req, httplib::Response& res) {
        if (req.path == "/health") return httplib::Server::HandlerResponse::Unhandled;
        std::string auth = req.get_header_value("Authorization");
        std::string given = auth.rfind("Bearer ", 0) == 0 ? auth.substr(7) : "";
        // go2rtc's ffmpeg source cannot send headers, so /live and /playback also take ?token=.
        bool media = req.path.rfind("/live/", 0) == 0 || req.path.rfind("/playback/", 0) == 0;
        if (given.empty() && media) given = req.get_param_value("token");
        if (tokenMatches(given, cfg.token)) return httplib::Server::HandlerResponse::Unhandled;
        sendError(res, 401, "unauthorized");
        return httplib::Server::HandlerResponse::Handled;
    });
    srv.Get("/health", [](const httplib::Request&, httplib::Response& res) {
        // NVR Viewer reads "playback" to know whether recordings can be played through here.
        res.set_content(std::string("{\"ok\":true,\"playback\":") + (g_playbackReady ? "true" : "false") + "}",
                        "application/json");
    });
    srv.Get("/devices", [&registry](const httplib::Request&, httplib::Response& res) {
        res.set_content(devicesJson(registry), "application/json");
    });
    srv.Put("/devices/keys", [&keys](const httplib::Request& req, httplib::Response& res) { handleKeys(keys, req, res); });
    std::string isapi = std::string("/isapi/") + DEVICE_RE + "/(ISAPI/.+)";
    auto onIsapi = [&cfg, &registry](const httplib::Request& req, httplib::Response& res) { handleIsapi(cfg, registry, req, res); };
    srv.Get(isapi, onIsapi);
    srv.Put(isapi, onIsapi);
    srv.Post(isapi, onIsapi);
    srv.Delete(isapi, onIsapi);
    srv.Get(std::string("/snapshot/") + DEVICE_RE + "/([0-9]{3,4})",
            [&cfg, &registry](const httplib::Request& req, httplib::Response& res) {
                long userId = registry.userIdOf(req.matches[1]);
                if (userId < 0) return sendError(res, 503, "device not connected");
                sendSnapshot(cfg, req.matches[1], userId, std::stoi(req.matches[2]), res);
            });
    srv.Get(std::string("/live/") + DEVICE_RE + "/([0-9]{3,4})",
            [&cfg, &registry](const httplib::Request& req, httplib::Response& res) { handleLive(cfg, registry, req, res); });
    srv.Get(std::string("/playback/") + DEVICE_RE + "/([0-9]{1,3})",
            [&cfg, &registry](const httplib::Request& req, httplib::Response& res) { handlePlayback(cfg, registry, req, res); });
}

void onSignal(int) {
    g_stop = true;
    if (g_server) g_server->stop();
}

}  // namespace

int main() {
    setvbuf(stdout, nullptr, _IOLBF, 0);
    Config cfg = loadConfig();
    if (cfg.publicIp.empty() || cfg.token.size() < 16) {
        printf("ISUP_PUBLIC_IP and GATEWAY_TOKEN (16+ chars) must be set\n");
        return 1;
    }
    if (!cfg.isupKey.empty() && (cfg.isupKey.size() < 8 || cfg.isupKey.size() > 32)) {
        printf("ISUP_KEY, when set, must be 8 to 32 characters\n");
        return 1;
    }
    Registry registry;
    KeyStore keys;  // filled by NVR Viewer; the shared ISUP_KEY (optional) covers the rest
    long cms = startCms(cfg, &registry, &keys);
    if (cms < 0) return 1;
    if (!startSms(cfg)) { stopCms(cms); return 1; }
    // Without the playback listener live video still works; /playback then answers 503.
    g_playbackReady = startPlaybackListen(cfg);
    printf("ISUP gateway: registration :%d, video :%d, playback :%d%s, API :%d, public address %s\n",
           cfg.cmsPort, cfg.smsPort, cfg.playbackPort, g_playbackReady ? "" : " (off)", cfg.httpPort, cfg.publicIp.c_str());

    httplib::Server srv;
    g_server = &srv;
    srv.new_task_queue = [] { return new httplib::ThreadPool(API_THREADS); };
    routes(srv, cfg, registry, keys);
    signal(SIGTERM, onSignal);
    signal(SIGINT, onSignal);
    signal(SIGPIPE, SIG_IGN);  // a viewer or ffmpeg going away must not end the process
    srv.listen("0.0.0.0", cfg.httpPort);

    stopPlaybackListen();
    stopSms();
    stopCms(cms);
    return 0;
}
