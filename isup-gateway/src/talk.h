// Two-way talk over ISUP: the CMS asks the recorder to open talk toward our voice listener
// (NET_ECMS_StartVoiceWithStmServer + NET_ECMS_StartPushVoiceStream), the recorder links to
// it (NET_ESTREAM_StartListenVoiceTalk), and G.711 frames go both ways on that link.
#pragma once
#include "config.h"
#include "registry.h"
#include "talk_core.h"

// Starts the voice-talk listener (after NET_ESTREAM_Init, i.e. after startSms). False on failure.
bool startTalkListen(const Config& cfg);
void stopTalkListen();
// Ends every talk of a recorder that went offline.
void closeDeviceTalks(long userId);
size_t openTalkCount();

class IsupTalkBackend : public TalkBackend {
public:
    IsupTalkBackend(const Config& cfg, const Registry& registry) : cfg_(cfg), registry_(registry) {}
    bool readChannels(const std::string& deviceId, std::vector<TalkChannelInfo>& out, std::string& error) override;
    std::shared_ptr<TalkLink> open(const std::string& deviceId, int channel, std::string& error) override;

private:
    const Config& cfg_;
    const Registry& registry_;
};
