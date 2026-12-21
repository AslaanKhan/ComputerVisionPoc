// Two-way talk, the part that does not touch the SDK: which channels can talk (read from
// GET /ISAPI/System/TwoWayAudio/channels), and the WebSocket session that moves G.711 audio
// between a client and an open talk link. The ISUP side is behind TalkBackend (talk.cpp), so
// tests/ws_talk_test.cpp runs the whole session against a fake recorder.
#pragma once
#include <atomic>
#include <functional>
#include <memory>
#include <string>
#include <vector>
#include "g711.h"
#include "ws.h"

struct TalkChannelInfo {
    int id = 0;
    bool enabled = false;
    std::string codec;        // audioCompressionType as the recorder reports it, e.g. "G.711ulaw"
    std::string inputType;    // audioInputType, e.g. "MicIn" (may be "")
};

// Parses a TwoWayAudioChannelList. False when the XML is not one.
bool parseTwoWayAudioChannels(const std::string& xml, std::vector<TalkChannelInfo>& out);
std::string talkChannelsJson(const std::vector<TalkChannelInfo>& channels);

// One open talk with a recorder (the device has linked its voice connection).
class TalkLink {
public:
    virtual ~TalkLink() = default;
    virtual G711 deviceCodec() const = 0;
    // Sends one frame of audio in the device's codec. False once the link is gone.
    virtual bool send(const std::string& frame) = 0;
    // Takes device audio waiting for the client (may be empty). False once the link is over.
    virtual bool take(std::string& out) = 0;
    virtual void close() = 0;
};

class TalkBackend {
public:
    virtual ~TalkBackend() = default;
    // Read-only: GET /ISAPI/System/TwoWayAudio/channels on the recorder.
    virtual bool readChannels(const std::string& deviceId, std::vector<TalkChannelInfo>& out, std::string& error) = 0;
    // Asks the recorder to open talk on `channel` and waits for its voice link.
    virtual std::shared_ptr<TalkLink> open(const std::string& deviceId, int channel, std::string& error) = 0;
};

struct TalkLimits {
    size_t frameBytes = 160;          // 20 ms of 8 kHz G.711 per SDK send
    int pollMs = 20;
    int maxSeconds = 1800;            // a talk session never lasts longer than this
    int idleSeconds = 60;             // ends when neither side sent audio for this long
    const std::atomic<bool>* stop = nullptr;
};

struct TalkRequest {
    std::string deviceId;
    int channel = 0;
    G711 codec = G711::MuLaw;   // what the client sends and wants back (?codec=g711u|g711a)
};

struct TalkPolicy {
    std::string token;                                   // GATEWAY_TOKEN (Authorization: Bearer)
    bool enabled = false;                                // ISUP_TALK_ENABLE
    std::string allowedDevices;                          // ISUP_TALK_DEVICES; empty = none
    std::function<bool(const std::string&)> isOnline;    // device registered right now
};

// Checks a WebSocket upgrade for GET /talk/<deviceId>/<channel>[?codec=]. Returns 0 with `out`
// filled when it may go ahead, else the HTTP status to answer with and `error`.
int checkTalkRequest(const ws::UpgradeRequest& req, const TalkPolicy& policy, TalkRequest& out, std::string& error);

// Runs one talk session on an accepted WebSocket until either side ends it. Messages:
//   server -> client text  {"type":"ready","codec":"g711u","deviceCodec":"g711a","sampleRate":8000,"frameBytes":160}
//                          {"type":"error","error":"..."}   {"type":"closed","reason":"..."}
//   client -> server binary  G.711 audio in `clientCodec` (any length up to 64 KB)
//   client -> server text    {"type":"stop"}
//   server -> client binary  the recorder's audio, converted to `clientCodec`
void runTalkSession(ws::Connection& conn, TalkBackend& backend, const std::string& deviceId, int channel,
                    G711 clientCodec, const TalkLimits& limits);
