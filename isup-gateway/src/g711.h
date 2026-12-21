// G.711 (ITU-T) µ-law and A-law, 8 kHz mono. The gateway only converts between the two, so a
// talk client may send either one whatever the recorder uses.
#pragma once
#include <cstdint>
#include <string>

enum class G711 { MuLaw, ALaw };

int16_t ulawToLinear(uint8_t u);
uint8_t linearToUlaw(int16_t pcm);
int16_t alawToLinear(uint8_t a);
uint8_t linearToAlaw(int16_t pcm);

// Converts a buffer from one law to the other (a copy when they are the same).
std::string transcodeG711(const std::string& in, G711 from, G711 to);

// "g711u"/"pcmu"/"ulaw" and "g711a"/"pcma"/"alaw" (any case). False for anything else.
bool g711FromName(const std::string& name, G711& out);
const char* g711Name(G711 c);  // "g711u" or "g711a"
