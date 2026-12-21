// Snapshots for devices that cannot send pictures over ISUP: keep the camera's stream
// open while someone is looking, decode only its keyframes with ffmpeg, and hand out the
// newest JPEG. A pump stops by itself once nobody has asked for a while.
#pragma once
#include <string>
#include "config.h"

// Fills `jpeg` with a recent frame of the camera in `streamId` (always from its sub-stream). Returns false and sets `error` on failure.
bool getSnapshot(const Config& cfg, const std::string& deviceId, long userId, int streamId,
                 std::string& jpeg, std::string& error);
