#include "ws.h"
#include <arpa/inet.h>
#include <netinet/in.h>
#include <poll.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>
#include <cctype>
#include <chrono>
#include <cstring>

namespace ws {

namespace {

const size_t MAX_HEAD_BYTES = 8192;
const size_t MAX_MESSAGE_BYTES = 64 * 1024;
const int HANDSHAKE_TIMEOUT_S = 5;
const int SEND_TIMEOUT_S = 5;
const char* WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

uint32_t rol(uint32_t v, int n) { return (v << n) | (v >> (32 - n)); }

std::string lower(std::string s) {
    for (auto& c : s) c = (char)std::tolower((unsigned char)c);
    return s;
}

std::string trim(const std::string& s) {
    size_t a = s.find_first_not_of(" \t");
    if (a == std::string::npos) return "";
    return s.substr(a, s.find_last_not_of(" \t\r") - a + 1);
}

int hexValue(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    c = (char)std::tolower((unsigned char)c);
    return (c >= 'a' && c <= 'f') ? c - 'a' + 10 : -1;
}

std::string percentDecode(const std::string& s) {
    std::string out;
    for (size_t i = 0; i < s.size(); i++) {
        if (s[i] == '+') out += ' ';
        else if (s[i] == '%' && i + 2 < s.size() && hexValue(s[i + 1]) >= 0 && hexValue(s[i + 2]) >= 0) {
            out += (char)(hexValue(s[i + 1]) * 16 + hexValue(s[i + 2]));
            i += 2;
        } else out += s[i];
    }
    return out;
}

void parseQuery(const std::string& q, std::map<std::string, std::string>& out) {
    size_t start = 0;
    while (start < q.size()) {
        size_t end = q.find('&', start);
        if (end == std::string::npos) end = q.size();
        std::string pair = q.substr(start, end - start);
        size_t eq = pair.find('=');
        if (!pair.empty()) out[percentDecode(pair.substr(0, eq))] = eq == std::string::npos ? "" : percentDecode(pair.substr(eq + 1));
        start = end + 1;
    }
}

std::string lengthBytes(size_t n, uint8_t maskBit) {
    std::string out;
    if (n < 126) {
        out += (char)(maskBit | n);
    } else if (n <= 0xffff) {
        out += (char)(maskBit | 126);
        out += (char)(n >> 8);
        out += (char)(n & 0xff);
    } else {
        out += (char)(maskBit | 127);
        for (int i = 7; i >= 0; i--) out += (char)((uint64_t)n >> (8 * i) & 0xff);
    }
    return out;
}

bool sendAll(int fd, const std::string& data) {
    size_t off = 0;
    while (off < data.size()) {
        ssize_t n = ::send(fd, data.data() + off, data.size() - off, MSG_NOSIGNAL);
        if (n <= 0) return false;
        off += (size_t)n;
    }
    return true;
}

const char* reasonPhrase(int status) {
    switch (status) {
        case 400: return "Bad Request";
        case 401: return "Unauthorized";
        case 403: return "Forbidden";
        case 404: return "Not Found";
        case 426: return "Upgrade Required";
        case 429: return "Too Many Requests";
        case 503: return "Service Unavailable";
        default: return "Error";
    }
}

void sendHttpError(int fd, int status, const std::string& error) {
    std::string body = "{\"error\":\"";
    for (char c : error) body += (c == '"' || c == '\\' || (unsigned char)c < 0x20) ? ' ' : c;
    body += "\"}";
    sendAll(fd, "HTTP/1.1 " + std::to_string(status) + " " + reasonPhrase(status) +
                    "\r\nContent-Type: application/json\r\nContent-Length: " + std::to_string(body.size()) +
                    "\r\nConnection: close\r\n\r\n" + body);
}

void setTimeouts(int fd, int recvS, int sendS) {
    timeval rt{recvS, 0}, st{sendS, 0};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &rt, sizeof(rt));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &st, sizeof(st));
}

bool readHead(int fd, std::string& head) {
    char buf[1024];
    while (head.find("\r\n\r\n") == std::string::npos) {
        if (head.size() > MAX_HEAD_BYTES) return false;
        ssize_t n = ::recv(fd, buf, sizeof(buf), 0);
        if (n <= 0) return false;
        head.append(buf, (size_t)n);
    }
    return true;
}

}  // namespace

std::string sha1(const std::string& data) {
    uint32_t h[5] = {0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0};
    std::string msg = data;
    uint64_t bits = (uint64_t)data.size() * 8;
    msg += (char)0x80;
    while (msg.size() % 64 != 56) msg += (char)0;
    for (int i = 7; i >= 0; i--) msg += (char)(bits >> (8 * i) & 0xff);
    for (size_t chunk = 0; chunk < msg.size(); chunk += 64) {
        uint32_t w[80];
        for (int i = 0; i < 16; i++) {
            const unsigned char* p = (const unsigned char*)msg.data() + chunk + 4 * i;
            w[i] = ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) | ((uint32_t)p[2] << 8) | p[3];
        }
        for (int i = 16; i < 80; i++) w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
        uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
        for (int i = 0; i < 80; i++) {
            uint32_t f, k;
            if (i < 20) { f = (b & c) | (~b & d); k = 0x5A827999; }
            else if (i < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
            else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
            else { f = b ^ c ^ d; k = 0xCA62C1D6; }
            uint32_t t = rol(a, 5) + f + e + k + w[i];
            e = d; d = c; c = rol(b, 30); b = a; a = t;
        }
        h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e;
    }
    std::string out;
    for (uint32_t v : h) for (int i = 3; i >= 0; i--) out += (char)(v >> (8 * i) & 0xff);
    return out;
}

std::string base64(const std::string& data) {
    static const char* t = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    size_t i = 0;
    for (; i + 2 < data.size(); i += 3) {
        uint32_t v = ((unsigned char)data[i] << 16) | ((unsigned char)data[i + 1] << 8) | (unsigned char)data[i + 2];
        out += t[v >> 18]; out += t[(v >> 12) & 63]; out += t[(v >> 6) & 63]; out += t[v & 63];
    }
    if (i + 1 == data.size()) {
        uint32_t v = (unsigned char)data[i] << 16;
        out += t[v >> 18]; out += t[(v >> 12) & 63]; out += "==";
    } else if (i + 2 == data.size()) {
        uint32_t v = ((unsigned char)data[i] << 16) | ((unsigned char)data[i + 1] << 8);
        out += t[v >> 18]; out += t[(v >> 12) & 63]; out += t[(v >> 6) & 63]; out += '=';
    }
    return out;
}

std::string acceptKey(const std::string& clientKey) { return base64(sha1(clientKey + WS_GUID)); }

std::string encodeFrame(int opcode, const std::string& payload) {
    return std::string(1, (char)(0x80 | opcode)) + lengthBytes(payload.size(), 0) + payload;
}

std::string encodeMaskedFrame(int opcode, const std::string& payload, uint32_t mask, bool fin) {
    std::string out(1, (char)((fin ? 0x80 : 0) | opcode));
    out += lengthBytes(payload.size(), 0x80);
    unsigned char key[4] = {(unsigned char)(mask >> 24), (unsigned char)(mask >> 16), (unsigned char)(mask >> 8),
                            (unsigned char)mask};
    out.append((const char*)key, 4);
    for (size_t i = 0; i < payload.size(); i++) out += (char)(payload[i] ^ key[i % 4]);
    return out;
}

long decodeFrame(const std::string& buf, size_t maxPayload, bool requireMask, Frame& out) {
    if (buf.size() < 2) return 0;
    const unsigned char* p = (const unsigned char*)buf.data();
    bool fin = p[0] & 0x80;
    int opcode = p[0] & 0x0f;
    if (p[0] & 0x70) return -1;
    if (opcode != CONTINUATION && opcode != TEXT && opcode != BINARY && opcode != CLOSE && opcode != PING && opcode != PONG) return -1;
    bool masked = p[1] & 0x80;
    if (requireMask && !masked) return -1;
    uint64_t len = p[1] & 0x7f;
    size_t pos = 2;
    if (len == 126) {
        if (buf.size() < 4) return 0;
        len = ((uint64_t)p[2] << 8) | p[3];
        pos = 4;
    } else if (len == 127) {
        if (buf.size() < 10) return 0;
        len = 0;
        for (int i = 0; i < 8; i++) len = (len << 8) | p[2 + i];
        pos = 10;
    }
    if (opcode >= CLOSE && (len > 125 || !fin)) return -1;
    if (len > maxPayload) return -1;
    unsigned char key[4] = {0, 0, 0, 0};
    if (masked) {
        if (buf.size() < pos + 4) return 0;
        memcpy(key, p + pos, 4);
        pos += 4;
    }
    if (buf.size() < pos + len) return 0;
    out.fin = fin;
    out.opcode = opcode;
    out.payload.assign(buf, pos, (size_t)len);
    if (masked) for (size_t i = 0; i < out.payload.size(); i++) out.payload[i] ^= key[i % 4];
    return (long)(pos + len);
}

bool parseUpgradeRequest(const std::string& head, UpgradeRequest& out) {
    size_t lineEnd = head.find("\r\n");
    if (lineEnd == std::string::npos) return false;
    std::string line = head.substr(0, lineEnd);
    size_t sp1 = line.find(' '), sp2 = line.rfind(' ');
    if (sp1 == std::string::npos || sp2 == sp1 || line.compare(sp2 + 1, 5, "HTTP/") != 0) return false;
    out.method = line.substr(0, sp1);
    std::string target = line.substr(sp1 + 1, sp2 - sp1 - 1);
    size_t q = target.find('?');
    out.path = target.substr(0, q);
    if (q != std::string::npos) parseQuery(target.substr(q + 1), out.query);
    size_t start = lineEnd + 2;
    while (start < head.size()) {
        size_t end = head.find("\r\n", start);
        if (end == std::string::npos || end == start) break;
        std::string h = head.substr(start, end - start);
        size_t colon = h.find(':');
        if (colon == std::string::npos) return false;
        out.headers[lower(trim(h.substr(0, colon)))] = trim(h.substr(colon + 1));
        start = end + 2;
    }
    return !out.path.empty() && out.path[0] == '/';
}

bool isWebSocketUpgrade(const UpgradeRequest& req) {
    auto get = [&](const char* k) {
        auto it = req.headers.find(k);
        return it == req.headers.end() ? std::string() : it->second;
    };
    return req.method == "GET" && lower(get("upgrade")) == "websocket" &&
           lower(get("connection")).find("upgrade") != std::string::npos && get("sec-websocket-version") == "13" &&
           get("sec-websocket-key").size() == 24;
}

Connection::Connection(int fd, UpgradeRequest req) : fd_(fd), req_(std::move(req)) {}

Connection::~Connection() { ::close(fd_); }

bool Connection::sendFrame(int opcode, const std::string& payload) {
    std::lock_guard<std::mutex> lock(sendMu_);
    if (closed_) return false;
    if (!sendAll(fd_, encodeFrame(opcode, payload))) {
        closed_ = true;
        return false;
    }
    return true;
}

bool Connection::sendText(const std::string& text) { return sendFrame(TEXT, text); }
bool Connection::sendBinary(const std::string& data) { return sendFrame(BINARY, data); }

void Connection::close(uint16_t code, const std::string& reason) {
    std::string payload;
    payload += (char)(code >> 8);
    payload += (char)(code & 0xff);
    payload += reason.substr(0, 120);
    sendFrame(CLOSE, payload);
    closed_ = true;
    ::shutdown(fd_, SHUT_WR);
}

int Connection::readSome(int waitMs) {
    pollfd pfd{fd_, POLLIN, 0};
    int r = ::poll(&pfd, 1, waitMs < 0 ? 0 : waitMs);
    if (r == 0) return 0;
    if (r < 0) return -1;
    char buf[16384];
    ssize_t n = ::recv(fd_, buf, sizeof(buf), 0);
    if (n <= 0) return -1;
    in_.append(buf, (size_t)n);
    return 1;
}

int Connection::receive(Frame& out, int waitMs) {
    auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(waitMs);
    for (;;) {
        if (closed_) return -1;
        Frame f;
        long used = decodeFrame(in_, MAX_MESSAGE_BYTES, true, f);
        if (used < 0) { close(1002, "protocol error"); return -1; }
        if (used > 0) {
            in_.erase(0, (size_t)used);
            if (f.opcode == PING) { sendFrame(PONG, f.payload); continue; }
            if (f.opcode == PONG) continue;
            if (f.opcode == CLOSE) { close(1000, ""); return -1; }
            bool starts = f.opcode != CONTINUATION;
            if (starts == hasPartial_) { close(1002, "bad fragmentation"); return -1; }
            if (starts) partial_ = f;
            else partial_.payload += f.payload;
            hasPartial_ = !f.fin;
            if (partial_.payload.size() > MAX_MESSAGE_BYTES) { close(1009, "message too big"); return -1; }
            if (f.fin) { out = std::move(partial_); out.fin = true; partial_ = Frame(); return 1; }
            continue;
        }
        int left = (int)std::chrono::duration_cast<std::chrono::milliseconds>(deadline - std::chrono::steady_clock::now()).count();
        if (left <= 0) return 0;
        int r = readSome(left);
        if (r < 0) { closed_ = true; return -1; }
        if (r == 0) return 0;
    }
}

bool Server::start(const std::string& host, int port, Gate gate, Handler handler, size_t maxConnections) {
    gate_ = std::move(gate);
    handler_ = std::move(handler);
    max_ = maxConnections;
    listenFd_ = ::socket(AF_INET, SOCK_STREAM, 0);
    if (listenFd_ < 0) return false;
    int one = 1;
    setsockopt(listenFd_, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons((uint16_t)port);
    if (inet_pton(AF_INET, host.c_str(), &addr.sin_addr) != 1 || ::bind(listenFd_, (sockaddr*)&addr, sizeof(addr)) != 0 ||
        ::listen(listenFd_, 16) != 0) {
        ::close(listenFd_);
        listenFd_ = -1;
        return false;
    }
    socklen_t len = sizeof(addr);
    getsockname(listenFd_, (sockaddr*)&addr, &len);
    port_ = ntohs(addr.sin_port);
    acceptThread_ = std::thread([this] { acceptLoop(); });
    return true;
}

void Server::stop() {
    if (listenFd_ < 0) return;
    stopping_ = true;
    if (acceptThread_.joinable()) acceptThread_.join();
    ::close(listenFd_);
    listenFd_ = -1;
    // Handlers watch their own stop flag; give them a moment to finish.
    for (int i = 0; i < 50 && active_ > 0; i++) std::this_thread::sleep_for(std::chrono::milliseconds(100));
}

void Server::acceptLoop() {
    while (!stopping_) {
        pollfd pfd{listenFd_, POLLIN, 0};
        if (::poll(&pfd, 1, 200) <= 0) continue;
        int fd = ::accept(listenFd_, nullptr, nullptr);
        if (fd < 0) continue;
        setTimeouts(fd, HANDSHAKE_TIMEOUT_S, SEND_TIMEOUT_S);
        if (active_ >= max_) {
            sendHttpError(fd, 429, "too many talk sessions");
            ::close(fd);
            continue;
        }
        active_++;
        std::thread([this, fd] { serve(fd); active_--; }).detach();
    }
}

void Server::serve(int fd) {
    std::string head;
    UpgradeRequest req;
    if (!readHead(fd, head) || !parseUpgradeRequest(head, req)) {
        sendHttpError(fd, 400, "bad request");
        ::close(fd);
        return;
    }
    if (!isWebSocketUpgrade(req)) {
        sendHttpError(fd, 426, "WebSocket upgrade required");
        ::close(fd);
        return;
    }
    std::string error;
    int status = gate_(req, error);
    if (status != 0) {
        sendHttpError(fd, status, error);
        ::close(fd);
        return;
    }
    std::string key = req.headers["sec-websocket-key"];
    if (!sendAll(fd, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                     "Sec-WebSocket-Accept: " + acceptKey(key) + "\r\n\r\n")) {
        ::close(fd);
        return;
    }
    setTimeouts(fd, 0, SEND_TIMEOUT_S);  // reads are polled from here on
    Connection conn(fd, std::move(req));
    handler_(conn);
    if (!conn.closed()) conn.close(1000, "");
}

}  // namespace ws
