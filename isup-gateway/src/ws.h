// A small RFC 6455 WebSocket server for the talk API (cpp-httplib 0.18.3 has no WebSocket).
// One thread per connection, a connection cap, text and binary messages, ping/pong and close.
// The frame codec and handshake helpers are pure functions, tested in tests/ws_talk_test.cpp.
#pragma once
#include <atomic>
#include <cstdint>
#include <functional>
#include <map>
#include <mutex>
#include <string>
#include <thread>

namespace ws {

enum Opcode { CONTINUATION = 0, TEXT = 1, BINARY = 2, CLOSE = 8, PING = 9, PONG = 10 };

struct Frame {
    bool fin = true;
    int opcode = 0;
    std::string payload;
};

std::string sha1(const std::string& data);    // 20 raw bytes
std::string base64(const std::string& data);
std::string acceptKey(const std::string& clientKey);  // Sec-WebSocket-Accept

std::string encodeFrame(int opcode, const std::string& payload);  // server frame, unmasked
std::string encodeMaskedFrame(int opcode, const std::string& payload, uint32_t mask, bool fin = true);
// Decodes one frame from the front of `buf`. Returns the bytes used, 0 when more bytes are
// needed, -1 when the frame is invalid (client frames must be masked; reserved bits must be 0;
// payload at most maxPayload; control frames short and unfragmented).
long decodeFrame(const std::string& buf, size_t maxPayload, bool requireMask, Frame& out);

struct UpgradeRequest {
    std::string method;
    std::string path;                                // without the query
    std::map<std::string, std::string> query;        // decoded
    std::map<std::string, std::string> headers;      // names in lower case
};
// Parses the request head (up to and including the blank line). False when malformed.
bool parseUpgradeRequest(const std::string& head, UpgradeRequest& out);
// True when the head asks for a WebSocket upgrade with a usable key and version 13.
bool isWebSocketUpgrade(const UpgradeRequest& req);

class Connection {
public:
    Connection(int fd, UpgradeRequest req);
    ~Connection();
    const UpgradeRequest& request() const { return req_; }
    bool sendText(const std::string& text);
    bool sendBinary(const std::string& data);
    // Waits up to waitMs for one whole message (TEXT or BINARY; fragments are joined).
    // Answers pings and a close by itself. Returns 1 for a message, 0 on timeout, -1 once closed.
    int receive(Frame& out, int waitMs);
    void close(uint16_t code, const std::string& reason);
    bool closed() const { return closed_; }

private:
    bool sendFrame(int opcode, const std::string& payload);
    int readSome(int waitMs);

    int fd_;
    UpgradeRequest req_;
    std::string in_;
    Frame partial_;
    bool hasPartial_ = false;
    std::mutex sendMu_;
    std::atomic<bool> closed_{false};
};

// Decides before the upgrade: 0 accepts, any other value is the HTTP status sent back
// (with `error` as a JSON body) and the connection is closed.
using Gate = std::function<int(const UpgradeRequest& req, std::string& error)>;
using Handler = std::function<void(Connection& conn)>;

class Server {
public:
    // Listens on host:port. False when the socket cannot be bound.
    bool start(const std::string& host, int port, Gate gate, Handler handler, size_t maxConnections);
    void stop();
    int port() const { return port_; }
    size_t active() const { return active_; }

private:
    void acceptLoop();
    void serve(int fd);

    int listenFd_ = -1;
    int port_ = 0;
    Gate gate_;
    Handler handler_;
    size_t max_ = 0;
    std::atomic<size_t> active_{0};
    std::atomic<bool> stopping_{false};
    std::thread acceptThread_;
};

}  // namespace ws
