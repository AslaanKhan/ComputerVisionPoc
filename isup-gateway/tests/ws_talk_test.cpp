// Two-way talk without a recorder: the WebSocket codec and handshake, G.711, the TwoWayAudio
// channel parser, the request gate, and whole talk sessions against a fake recorder over a
// real socket.
#include <arpa/inet.h>
#include <netinet/in.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>
#include <chrono>
#include <mutex>
#include <thread>
#include <vector>
#include "check.h"
#include "g711.h"
#include "talk_core.h"
#include "ws.h"

namespace {

std::string hex(const std::string& s) {
    static const char* d = "0123456789abcdef";
    std::string out;
    for (unsigned char c : s) { out += d[c >> 4]; out += d[c & 15]; }
    return out;
}

void testSha1Base64() {
    CHECK(hex(ws::sha1("abc")) == "a9993e364706816aba3e25717850c26c9cd0d89d");
    CHECK(hex(ws::sha1("")) == "da39a3ee5e6b4b0d3255bfef95601890afd80709");
    CHECK(hex(ws::sha1(std::string(1000, 'a'))) == "291e9a6c66994949b57ba5e650361e98fc36b1ba");
    CHECK(ws::base64("") == "" && ws::base64("f") == "Zg==" && ws::base64("fo") == "Zm8=" && ws::base64("foo") == "Zm9v");
    CHECK(ws::acceptKey("dGhlIHNhbXBsZSBub25jZQ==") == "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");  // RFC 6455 example
}

void testFrames() {
    ws::Frame f;
    // RFC 6455 5.7: a masked "Hello".
    std::string masked = ws::encodeMaskedFrame(ws::TEXT, "Hello", 0x37fa213d);
    CHECK(hex(masked) == "818537fa213d7f9f4d5158");
    CHECK(ws::decodeFrame(masked, 1024, true, f) == 11 && f.payload == "Hello" && f.opcode == ws::TEXT && f.fin);
    CHECK(hex(ws::encodeFrame(ws::TEXT, "Hello")) == "810548656c6c6f");
    CHECK(ws::decodeFrame(ws::encodeFrame(ws::TEXT, "Hello"), 1024, true, f) == -1);  // client frames must be masked
    CHECK(ws::decodeFrame(masked.substr(0, 6), 1024, true, f) == 0);                    // incomplete
    std::string big(70000, 'x');
    std::string bigFrame = ws::encodeMaskedFrame(ws::BINARY, big, 1);
    CHECK(ws::decodeFrame(bigFrame, 100000, true, f) == (long)bigFrame.size() && f.payload == big);
    CHECK(ws::decodeFrame(bigFrame, 65536, true, f) == -1);                              // too big
    std::string mid(300, 'y');
    CHECK(ws::decodeFrame(ws::encodeMaskedFrame(ws::BINARY, mid, 2), 1024, true, f) > 0 && f.payload == mid);
    std::string rsv = masked;
    rsv[0] = (char)(rsv[0] | 0x40);
    CHECK(ws::decodeFrame(rsv, 1024, true, f) == -1);
    CHECK(ws::decodeFrame(ws::encodeMaskedFrame(ws::PING, "p", 3, false), 1024, true, f) == -1);  // fragmented control
    CHECK(ws::decodeFrame(ws::encodeMaskedFrame(3, "x", 3), 1024, true, f) == -1);                  // unknown opcode
}

void testUpgradeParse() {
    std::string head =
        "GET /talk/J13218363/1?codec=g711a&x=a%20b HTTP/1.1\r\nHost: gw\r\nUpgrade: WebSocket\r\n"
        "Connection: keep-alive, Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
        "Sec-WebSocket-Version: 13\r\nAuthorization: Bearer abc\r\n\r\n";
    ws::UpgradeRequest r;
    CHECK(ws::parseUpgradeRequest(head, r));
    CHECK(r.method == "GET" && r.path == "/talk/J13218363/1");
    CHECK(r.query["codec"] == "g711a" && r.query["x"] == "a b");
    CHECK(r.headers["authorization"] == "Bearer abc");
    CHECK(ws::isWebSocketUpgrade(r));
    r.headers["sec-websocket-version"] = "8";
    CHECK(!ws::isWebSocketUpgrade(r));
    ws::UpgradeRequest bad;
    CHECK(!ws::parseUpgradeRequest("nonsense\r\n\r\n", bad));
}

void testG711() {
    CHECK(linearToUlaw(0) == 0xff && linearToAlaw(0) == 0xd5);
    CHECK(ulawToLinear(0xff) == 0 && ulawToLinear(0x00) == -32124 && ulawToLinear(0x80) == 32124);
    CHECK(alawToLinear(0xd5) == 8 && alawToLinear(0x55) == -8 && alawToLinear(0xaa) == 32256);
    bool stable = true;
    for (int b = 0; b < 256; b++) {
        stable = stable && ulawToLinear(linearToUlaw(ulawToLinear((uint8_t)b))) == ulawToLinear((uint8_t)b);
        stable = stable && linearToAlaw(alawToLinear((uint8_t)b)) == b;
    }
    CHECK(stable);
    // A sine through either law stays within the coarsest step of the original.
    int worst = 0;
    for (int i = 0; i < 8000; i++) {
        int16_t v = (int16_t)(i * 8 - 32000);
        worst = std::max(worst, std::abs(ulawToLinear(linearToUlaw(v)) - v));
        worst = std::max(worst, std::abs(alawToLinear(linearToAlaw(v)) - v));
    }
    CHECK(worst <= 1024);
    std::string mu = {(char)0xff, (char)0x00, (char)0x80, (char)0x7f};
    std::string a = transcodeG711(mu, G711::MuLaw, G711::ALaw);
    CHECK(a.size() == 4 && (uint8_t)a[0] == 0xd5);
    CHECK(transcodeG711(mu, G711::MuLaw, G711::MuLaw) == mu);
    G711 c;
    CHECK(g711FromName("PCMA", c) && c == G711::ALaw && g711FromName("G.711ulaw", c) && c == G711::MuLaw);
    CHECK(!g711FromName("G.722.1", c) && !g711FromName("", c));
}

const char* CHANNELS_XML =
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
    "<TwoWayAudioChannelList version=\"2.0\" xmlns=\"http://www.hikvision.com/ver20/XMLSchema\">\n"
    "<TwoWayAudioChannel version=\"2.0\"><id>1</id><enabled>false</enabled>"
    "<audioCompressionType>G.711ulaw</audioCompressionType><audioInputType>MicIn</audioInputType>"
    "<speakerVolume>50</speakerVolume></TwoWayAudioChannel>\n"
    "<TwoWayAudioChannel><id>2</id><enabled>true</enabled><audioCompressionType>G.726</audioCompressionType>"
    "</TwoWayAudioChannel>\n</TwoWayAudioChannelList>";

void testChannels() {
    std::vector<TalkChannelInfo> ch;
    CHECK(parseTwoWayAudioChannels(CHANNELS_XML, ch));
    CHECK(ch.size() == 2 && ch[0].id == 1 && !ch[0].enabled && ch[0].codec == "G.711ulaw" && ch[0].inputType == "MicIn");
    CHECK(ch[1].id == 2 && ch[1].enabled && ch[1].codec == "G.726");
    std::string j = talkChannelsJson(ch);
    CHECK(j == "{\"channels\":[{\"id\":1,\"enabled\":false,\"codec\":\"G.711ulaw\",\"g711\":true,\"inputType\":\"MicIn\"},"
               "{\"id\":2,\"enabled\":true,\"codec\":\"G.726\",\"g711\":false,\"inputType\":\"\"}]}");
    CHECK(!parseTwoWayAudioChannels("<ResponseStatus/>", ch));
    CHECK(parseTwoWayAudioChannels("<TwoWayAudioChannelList/>", ch) && ch.empty());
}

ws::UpgradeRequest talkReq(const std::string& path, const std::string& token, const std::string& codec = "") {
    ws::UpgradeRequest r;
    r.method = "GET";
    r.path = path;
    if (!token.empty()) r.headers["authorization"] = "Bearer " + token;
    if (!codec.empty()) r.query["codec"] = codec;
    return r;
}

const char* TOKEN = "0123456789abcdef0123";

TalkPolicy policy(bool enabled = true) {
    TalkPolicy p;
    p.token = TOKEN;
    p.enabled = enabled;
    p.allowedDevices = "J13218363,other";
    p.isOnline = [](const std::string& id) { return id == "J13218363"; };
    return p;
}

void testGate() {
    TalkRequest r;
    std::string e;
    CHECK(checkTalkRequest(talkReq("/talk/J13218363/1", ""), policy(), r, e) == 401);
    CHECK(checkTalkRequest(talkReq("/talk/J13218363/1", "wrong-token-wrong-tok"), policy(), r, e) == 401);
    CHECK(checkTalkRequest(talkReq("/talk/J13218363", TOKEN), policy(), r, e) == 404);
    CHECK(checkTalkRequest(talkReq("/talk/J13218363/1", TOKEN), policy(false), r, e) == 503);
    CHECK(checkTalkRequest(talkReq("/talk/J13218363/0", TOKEN), policy(), r, e) == 400);
    CHECK(checkTalkRequest(talkReq("/talk/J13218363/1", TOKEN, "opus"), policy(), r, e) == 400);
    CHECK(checkTalkRequest(talkReq("/talk/notallowed/1", TOKEN), policy(), r, e) == 403);
    CHECK(checkTalkRequest(talkReq("/talk/other/1", TOKEN), policy(), r, e) == 503);
    TalkPolicy nobody = policy();
    nobody.allowedDevices = "";
    CHECK(checkTalkRequest(talkReq("/talk/J13218363/1", TOKEN), nobody, r, e) == 403);
    CHECK(checkTalkRequest(talkReq("/talk/J13218363/2", TOKEN, "g711a"), policy(), r, e) == 0);
    CHECK(r.deviceId == "J13218363" && r.channel == 2 && r.codec == G711::ALaw);
}

// A recorder that never leaves this process.
struct FakeLink : TalkLink {
    G711 codec = G711::ALaw;
    std::mutex mu;
    std::vector<std::string> sent;
    std::string toClient;
    bool closed = false;
    G711 deviceCodec() const override { return codec; }
    bool send(const std::string& frame) override {
        std::lock_guard<std::mutex> l(mu);
        sent.push_back(frame);
        return !closed;
    }
    bool take(std::string& out) override {
        std::lock_guard<std::mutex> l(mu);
        out.swap(toClient);
        toClient.clear();
        return !closed;
    }
    void close() override {
        std::lock_guard<std::mutex> l(mu);
        closed = true;
    }
};

struct FakeBackend : TalkBackend {
    std::vector<TalkChannelInfo> channels;
    std::shared_ptr<FakeLink> link = std::make_shared<FakeLink>();
    int opens = 0;
    bool readChannels(const std::string&, std::vector<TalkChannelInfo>& out, std::string&) override {
        out = channels;
        return true;
    }
    std::shared_ptr<TalkLink> open(const std::string&, int, std::string&) override {
        opens++;
        return link;
    }
};

// A raw-socket WebSocket client, so the server is tested against bytes, not against itself.
struct Client {
    int fd = -1;
    std::string in;
    bool connectTo(int port, const std::string& path, const std::string& token, std::string& answer) {
        fd = socket(AF_INET, SOCK_STREAM, 0);
        sockaddr_in a{};
        a.sin_family = AF_INET;
        a.sin_port = htons((uint16_t)port);
        inet_pton(AF_INET, "127.0.0.1", &a.sin_addr);
        if (connect(fd, (sockaddr*)&a, sizeof(a)) != 0) return false;
        std::string req = "GET " + path + " HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n" +
                          (token.empty() ? "" : "Authorization: Bearer " + token + "\r\n") + "\r\n";
        send(fd, req.data(), req.size(), MSG_NOSIGNAL);
        while (in.find("\r\n\r\n") == std::string::npos && readMore(2000)) {}
        size_t end = in.find("\r\n\r\n");
        if (end == std::string::npos) return false;
        answer = in.substr(0, end + 4);
        in.erase(0, end + 4);
        return true;
    }
    bool readMore(int ms) {
        pollfd p{fd, POLLIN, 0};
        if (poll(&p, 1, ms) <= 0) return false;
        char buf[8192];
        ssize_t n = recv(fd, buf, sizeof(buf), 0);
        if (n <= 0) return false;
        in.append(buf, (size_t)n);
        return true;
    }
    bool next(ws::Frame& f, int ms = 2000) {
        auto until = std::chrono::steady_clock::now() + std::chrono::milliseconds(ms);
        for (;;) {
            long used = ws::decodeFrame(in, 1 << 20, false, f);
            if (used > 0) { in.erase(0, (size_t)used); return true; }
            if (used < 0) return false;
            auto left = std::chrono::duration_cast<std::chrono::milliseconds>(until - std::chrono::steady_clock::now()).count();
            if (left <= 0 || !readMore((int)left)) return false;
        }
    }
    void sendFrame(int opcode, const std::string& payload) {
        std::string f = ws::encodeMaskedFrame(opcode, payload, 0x12345678);
        send(fd, f.data(), f.size(), MSG_NOSIGNAL);
    }
    ~Client() { if (fd >= 0) close(fd); }
};

struct TalkServer {
    ws::Server server;
    FakeBackend backend;
    TalkLimits limits;
    TalkServer() {
        limits.idleSeconds = 5;
        server.start(
            "127.0.0.1", 0,
            [](const ws::UpgradeRequest& req, std::string& error) {
                TalkRequest r;
                return checkTalkRequest(req, policy(), r, error);
            },
            [this](ws::Connection& conn) {
                TalkRequest r;
                std::string e;
                checkTalkRequest(conn.request(), policy(), r, e);
                runTalkSession(conn, backend, r.deviceId, r.channel, r.codec, limits);
            },
            2);
    }
    ~TalkServer() { server.stop(); }
};

void testTalkSession() {
    TalkServer ts;
    ts.backend.channels = {TalkChannelInfo{1, false, "G.711alaw", "MicIn"}};
    CHECK(ts.server.port() > 0);
    Client c;
    std::string answer;
    CHECK(c.connectTo(ts.server.port(), "/talk/J13218363/1?codec=g711u", TOKEN, answer));
    CHECK(answer.find("101 Switching Protocols") != std::string::npos);
    CHECK(answer.find("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=") != std::string::npos);
    ws::Frame f;
    CHECK(c.next(f) && f.opcode == ws::TEXT);
    CHECK(f.payload == "{\"type\":\"ready\",\"codec\":\"g711u\",\"deviceCodec\":\"g711a\",\"sampleRate\":8000,\"frameBytes\":160}");

    // 400 bytes of µ-law: two whole 160-byte frames go to the recorder as A-law, 80 wait.
    std::string mic;
    for (int i = 0; i < 400; i++) mic += (char)(i & 0xff);
    c.sendFrame(ws::BINARY, mic);
    c.sendFrame(ws::PING, "hi");
    CHECK(c.next(f) && f.opcode == ws::PONG && f.payload == "hi");
    std::this_thread::sleep_for(std::chrono::milliseconds(150));
    {
        std::lock_guard<std::mutex> l(ts.backend.link->mu);
        CHECK(ts.backend.link->sent.size() == 2);
        if (ts.backend.link->sent.size() == 2) {
            CHECK(ts.backend.link->sent[0] == transcodeG711(mic.substr(0, 160), G711::MuLaw, G711::ALaw));
            CHECK(ts.backend.link->sent[1] == transcodeG711(mic.substr(160, 160), G711::MuLaw, G711::ALaw));
        }
        ts.backend.link->toClient = std::string(160, (char)0xd5);  // A-law silence from the recorder
    }
    std::string expected = transcodeG711(std::string(160, (char)0xd5), G711::ALaw, G711::MuLaw);
    CHECK(c.next(f) && f.opcode == ws::BINARY && f.payload == expected);  // converted to the client's µ-law
    CHECK((uint8_t)expected[0] == 0xfe);                                    // +8 in µ-law

    c.sendFrame(ws::TEXT, "{\"type\":\"stop\"}");
    CHECK(c.next(f) && f.opcode == ws::TEXT && f.payload == "{\"type\":\"closed\",\"reason\":\"client stopped\"}");
    CHECK(c.next(f) && f.opcode == ws::CLOSE);
    std::this_thread::sleep_for(std::chrono::milliseconds(50));
    std::lock_guard<std::mutex> l(ts.backend.link->mu);
    CHECK(ts.backend.link->closed && ts.backend.opens == 1);
}

void testTalkRefusals() {
    TalkServer ts;
    ts.backend.channels = {TalkChannelInfo{1, false, "G.711ulaw", ""}};
    {
        Client c;  // no token: refused before the upgrade
        std::string answer;
        CHECK(c.connectTo(ts.server.port(), "/talk/J13218363/1", "", answer));
        CHECK(answer.rfind("HTTP/1.1 401", 0) == 0);
    }
    {
        Client c;  // channel 2 is not a two-way audio channel: error, close, and no talk opened
        std::string answer;
        CHECK(c.connectTo(ts.server.port(), "/talk/J13218363/2", TOKEN, answer));
        CHECK(answer.find("101") != std::string::npos);
        ws::Frame f;
        CHECK(c.next(f) && f.opcode == ws::TEXT && f.payload.find("has no two-way audio") != std::string::npos);
        CHECK(c.next(f) && f.opcode == ws::CLOSE && f.payload.size() >= 2 &&
              (((unsigned char)f.payload[0] << 8) | (unsigned char)f.payload[1]) == 4404);
        CHECK(ts.backend.opens == 0);
    }
    {
        Client c;  // not a WebSocket request at all
        c.fd = socket(AF_INET, SOCK_STREAM, 0);
        sockaddr_in a{};
        a.sin_family = AF_INET;
        a.sin_port = htons((uint16_t)ts.server.port());
        inet_pton(AF_INET, "127.0.0.1", &a.sin_addr);
        CHECK(connect(c.fd, (sockaddr*)&a, sizeof(a)) == 0);
        std::string plain = "GET /talk/J13218363/1 HTTP/1.1\r\nHost: x\r\n\r\n";
        send(c.fd, plain.data(), plain.size(), MSG_NOSIGNAL);
        while (c.readMore(500)) {}
        CHECK(c.in.rfind("HTTP/1.1 426", 0) == 0);
    }
}

}  // namespace

int main() {
    testSha1Base64();
    testFrames();
    testUpgradeParse();
    testG711();
    testChannels();
    testGate();
    testTalkSession();
    testTalkRefusals();
    return finish("ws_talk_test");
}
