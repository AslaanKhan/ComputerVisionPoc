#include "g711.h"
#include <cctype>

namespace {
const int ULAW_BIAS = 0x84;
const int ULAW_CLIP = 32635;
}  // namespace

int16_t ulawToLinear(uint8_t u) {
    u = (uint8_t)~u;
    int t = ((u & 0x0f) << 3) + ULAW_BIAS;
    t <<= (u & 0x70) >> 4;
    return (int16_t)((u & 0x80) ? (ULAW_BIAS - t) : (t - ULAW_BIAS));
}

uint8_t linearToUlaw(int16_t pcm) {
    int v = pcm;
    int sign = (v >> 8) & 0x80;
    if (sign) v = -v;
    if (v > ULAW_CLIP) v = ULAW_CLIP;
    v += ULAW_BIAS;
    int exponent = 7;
    for (int mask = 0x4000; (v & mask) == 0 && exponent > 0; mask >>= 1) exponent--;
    int mantissa = (v >> (exponent + 3)) & 0x0f;
    return (uint8_t) ~(sign | (exponent << 4) | mantissa);
}

int16_t alawToLinear(uint8_t a) {
    a ^= 0x55;
    int t = (a & 0x0f) << 4;
    int seg = (a & 0x70) >> 4;
    if (seg == 0) t += 8;
    else if (seg == 1) t += 0x108;
    else t = (t + 0x108) << (seg - 1);
    return (int16_t)((a & 0x80) ? t : -t);
}

// The 13-bit reference coder (ITU-T G.711 / Sun g711.c).
uint8_t linearToAlaw(int16_t pcm) {
    int v = pcm >> 3;
    int mask = 0xd5;  // positive: sign bit set, even bits inverted
    if (v < 0) {
        mask = 0x55;
        v = -v - 1;
    }
    int seg = 0;
    for (int bound = 0x1f; v > bound && seg < 8; bound = (bound << 1) | 1) seg++;
    if (seg >= 8) return (uint8_t)(0x7f ^ mask);
    int aval = seg << 4;
    aval |= seg < 2 ? (v >> 1) & 0x0f : (v >> seg) & 0x0f;
    return (uint8_t)(aval ^ mask);
}

std::string transcodeG711(const std::string& in, G711 from, G711 to) {
    if (from == to) return in;
    std::string out(in.size(), '\0');
    for (size_t i = 0; i < in.size(); i++) {
        uint8_t b = (uint8_t)in[i];
        out[i] = (char)(from == G711::MuLaw ? linearToAlaw(ulawToLinear(b)) : linearToUlaw(alawToLinear(b)));
    }
    return out;
}

bool g711FromName(const std::string& name, G711& out) {
    std::string n;
    for (char c : name) n += (char)std::tolower((unsigned char)c);
    if (n == "g711u" || n == "pcmu" || n == "ulaw" || n == "g.711ulaw" || n == "g711ulaw") {
        out = G711::MuLaw;
        return true;
    }
    if (n == "g711a" || n == "pcma" || n == "alaw" || n == "g.711alaw" || n == "g711alaw") {
        out = G711::ALaw;
        return true;
    }
    return false;
}

const char* g711Name(G711 c) { return c == G711::MuLaw ? "g711u" : "g711a"; }
