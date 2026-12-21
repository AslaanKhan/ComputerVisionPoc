#include "talk_core.h"
#include <chrono>
#include <regex>
#include <cstdio>
#include <cstdlib>
#include "config.h"  // listHas
#include "events.h"  // jsonString

namespace {

std::string trim(const std::string& s) {
    size_t a = s.find_first_not_of(" \t\r\n");
    if (a == std::string::npos) return "";
    return s.substr(a, s.find_last_not_of(" \t\r\n") - a + 1);
}

std::string tagText(const std::string& xml, const std::string& tag) {
    size_t open = xml.find("<" + tag + ">");
    if (open == std::string::npos) return "";
    size_t start = open + tag.size() + 2;
    size_t close = xml.find("</" + tag + ">", start);
    return close == std::string::npos ? "" : trim(xml.substr(start, close - start));
}

void sendError(ws::Connection& conn, const std::string& msg, uint16_t code) {
    conn.sendText("{\"type\":\"error\",\"error\":" + jsonString(msg) + "}");
    conn.close(code, "");
}

std::string readyJson(G711 client, G711 device, size_t frameBytes) {
    return std::string("{\"type\":\"ready\",\"codec\":\"") + g711Name(client) + "\",\"deviceCodec\":\"" +
           g711Name(device) + "\",\"sampleRate\":8000,\"frameBytes\":" + std::to_string(frameBytes) + "}";
}

// Client audio is cut into SDK-sized frames; a partial frame waits for the next message.
bool forwardClientAudio(TalkLink& link, std::string& pending, size_t frameBytes) {
    size_t off = 0;
    for (; off + frameBytes <= pending.size(); off += frameBytes) {
        if (!link.send(pending.substr(off, frameBytes))) return false;
    }
    pending.erase(0, off);
    return true;
}

bool isStopMessage(const std::string& text) {
    return text.find("\"type\"") != std::string::npos && text.find("\"stop\"") != std::string::npos;
}

bool sameToken(const std::string& given, const std::string& want) {
    if (want.empty() || given.size() != want.size()) return false;
    unsigned char diff = 0;
    for (size_t i = 0; i < want.size(); i++) diff |= (unsigned char)(given[i] ^ want[i]);
    return diff == 0;
}

}  // namespace

int checkTalkRequest(const ws::UpgradeRequest& req, const TalkPolicy& policy, TalkRequest& out, std::string& error) {
    auto auth = req.headers.find("authorization");
    std::string given = auth != req.headers.end() && auth->second.rfind("Bearer ", 0) == 0 ? auth->second.substr(7) : "";
    if (!sameToken(given, policy.token)) { error = "unauthorized"; return 401; }
    static const std::regex path("^/talk/([A-Za-z0-9_-]{1,64})/([0-9]{1,2})$");
    std::smatch m;
    if (!std::regex_match(req.path, m, path)) { error = "use /talk/<deviceId>/<channel>"; return 404; }
    if (!policy.enabled) { error = "talk is off on this gateway (ISUP_TALK_ENABLE)"; return 503; }
    out.deviceId = m[1];
    out.channel = std::stoi(m[2]);
    if (out.channel < 1) { error = "bad channel"; return 400; }
    auto codec = req.query.find("codec");
    if (codec != req.query.end() && !g711FromName(codec->second, out.codec)) { error = "codec must be g711u or g711a"; return 400; }
    if (!listHas(policy.allowedDevices, out.deviceId)) { error = "talk is not allowed for this device (ISUP_TALK_DEVICES)"; return 403; }
    if (!policy.isOnline || !policy.isOnline(out.deviceId)) { error = "device not connected"; return 503; }
    return 0;
}

bool parseTwoWayAudioChannels(const std::string& xml, std::vector<TalkChannelInfo>& out) {
    if (xml.find("TwoWayAudioChannelList") == std::string::npos) return false;
    out.clear();
    size_t at = 0;
    while ((at = xml.find("<TwoWayAudioChannel", at)) != std::string::npos) {
        size_t nameEnd = at + 19;  // strlen("<TwoWayAudioChannel")
        if (nameEnd < xml.size() && xml[nameEnd] != '>' && xml[nameEnd] != ' ') { at = nameEnd; continue; }
        size_t end = xml.find("</TwoWayAudioChannel>", nameEnd);
        if (end == std::string::npos) break;
        std::string block = xml.substr(nameEnd, end - nameEnd);
        TalkChannelInfo c;
        c.id = std::atoi(tagText(block, "id").c_str());
        c.enabled = tagText(block, "enabled") == "true";
        c.codec = tagText(block, "audioCompressionType");
        c.inputType = tagText(block, "audioInputType");
        if (c.id > 0) out.push_back(c);
        at = end;
    }
    return true;
}

std::string talkChannelsJson(const std::vector<TalkChannelInfo>& channels) {
    std::string out = "{\"channels\":[";
    for (size_t i = 0; i < channels.size(); i++) {
        const auto& c = channels[i];
        G711 g;
        out += std::string(i ? "," : "") + "{\"id\":" + std::to_string(c.id) + ",\"enabled\":" +
               (c.enabled ? "true" : "false") + ",\"codec\":" + jsonString(c.codec) +
               ",\"g711\":" + (g711FromName(c.codec, g) ? "true" : "false") +
               ",\"inputType\":" + jsonString(c.inputType) + "}";
    }
    return out + "]}";
}

void runTalkSession(ws::Connection& conn, TalkBackend& backend, const std::string& deviceId, int channel,
                    G711 clientCodec, const TalkLimits& limits) {
    std::vector<TalkChannelInfo> channels;
    std::string error;
    // Read-only check first: the recorder must list this channel as a two-way audio channel.
    if (!backend.readChannels(deviceId, channels, error)) return sendError(conn, "cannot read two-way audio channels: " + error, 4502);
    bool listed = false;
    for (const auto& c : channels) listed = listed || c.id == channel;
    if (!listed) return sendError(conn, "channel " + std::to_string(channel) + " has no two-way audio on this recorder", 4404);

    auto link = backend.open(deviceId, channel, error);
    if (!link) return sendError(conn, error, 4502);
    G711 device = link->deviceCodec();
    conn.sendText(readyJson(clientCodec, device, limits.frameBytes));

    using clock = std::chrono::steady_clock;
    auto started = clock::now(), lastAudio = clock::now();
    std::string pending, reason = "client closed";
    for (;;) {
        if (limits.stop && *limits.stop) { reason = "gateway stopping"; break; }
        if (clock::now() - started > std::chrono::seconds(limits.maxSeconds)) { reason = "time limit"; break; }
        if (clock::now() - lastAudio > std::chrono::seconds(limits.idleSeconds)) { reason = "idle"; break; }
        ws::Frame msg;
        int r = conn.receive(msg, limits.pollMs);
        if (r < 0) break;
        if (r > 0 && msg.opcode == ws::TEXT && isStopMessage(msg.payload)) { reason = "client stopped"; break; }
        if (r > 0 && msg.opcode == ws::BINARY && !msg.payload.empty()) {
            pending += transcodeG711(msg.payload, clientCodec, device);
            lastAudio = clock::now();
            if (!forwardClientAudio(*link, pending, limits.frameBytes)) { reason = "recorder ended talk"; break; }
        }
        std::string fromDevice;
        if (!link->take(fromDevice)) { reason = "recorder ended talk"; break; }
        if (!fromDevice.empty()) {
            lastAudio = clock::now();
            if (!conn.sendBinary(transcodeG711(fromDevice, device, clientCodec))) break;
        }
    }
    link->close();
    if (!conn.closed()) {
        conn.sendText("{\"type\":\"closed\",\"reason\":" + jsonString(reason) + "}");
        conn.close(1000, "");
    }
}
