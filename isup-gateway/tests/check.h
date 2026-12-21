// A tiny test helper: CHECK keeps going after a failure and counts it; main returns the count.
#pragma once
#include <cstdio>

static int g_failures = 0;
#define CHECK(cond)                                                                  \
    do {                                                                             \
        if (!(cond)) {                                                               \
            g_failures++;                                                            \
            std::printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);              \
        }                                                                            \
    } while (0)

inline int finish(const char* name) {
    if (g_failures == 0) std::printf("%s: ok\n", name);
    else std::printf("%s: %d failure(s)\n", name, g_failures);
    return g_failures == 0 ? 0 : 1;
}
