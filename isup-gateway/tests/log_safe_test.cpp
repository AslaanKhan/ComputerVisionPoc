// Checks the log hygiene helpers: logSafe (printable, cut short) and LogLimiter (once a minute
// per key, a cap over all keys, bounded memory). Needs nothing; prints "ok" and exits 0.
#include <string>
#include "check.h"
#include "log_safe.h"

static void testLogSafe() {
    CHECK(logSafe("") == "");
    CHECK(logSafe("NVR-01_a") == "NVR-01_a");
    // Control characters, ANSI escapes and non-ASCII bytes become '?'.
    CHECK(logSafe("a\nb\rc\td") == "a?b?c?d");
    CHECK(logSafe("\x1b[31mred") == "?[31mred");
    CHECK(logSafe(std::string("a\0b", 3)) == "a?b");
    CHECK(logSafe("caf\xc3\xa9") == "caf??");
    CHECK(logSafe("\x7f~ ") == "?~ ");
    // Exactly the limit is kept whole; one more is cut and marked.
    std::string s32(32, 'x');
    CHECK(logSafe(s32) == s32);
    CHECK(logSafe(s32 + "y") == s32 + "...");
    CHECK(logSafe(std::string(256, '\x01')) == std::string(32, '?') + "...");
    CHECK(logSafe("abcdef", 3) == "abc...");
    CHECK(logSafe("fe80::1", LOG_ADDRESS_CHARS) == "fe80::1");
    CHECK(suppressedNote(0) == "");
    CHECK(suppressedNote(7) == " (7 more suppressed)");
}

static void testOncePerKeyPerWindow() {
    LogLimiter lim(60, 1024, 100);
    unsigned long n = 99;
    CHECK(lim.allow("a", 1000, n) && n == 0);
    CHECK(!lim.allow("a", 1001, n));
    CHECK(!lim.allow("a", 1059, n));
    CHECK(lim.allow("b", 1059, n) && n == 0);  // another key is not held back
    CHECK(lim.allow("a", 1060, n) && n == 2);  // a minute later, with the count of the rest
    CHECK(!lim.allow("a", 1061, n));
    CHECK(lim.allow("a", 1200, n) && n == 1);
    CHECK(lim.allow("a", 1300, n) && n == 0);
}

static void testCapOverAllKeys() {
    LogLimiter lim(60, 1024, 3);
    unsigned long n = 0;
    CHECK(lim.allow("id1", 5000, n));
    CHECK(lim.allow("id2", 5000, n));
    CHECK(lim.allow("id3", 5001, n));
    CHECK(!lim.allow("id4", 5002, n));  // a rotating-ID flood stops at the cap
    CHECK(!lim.allow("id4", 5003, n));
    CHECK(!lim.allow("id5", 5004, n));
    // Next window: id4 has not written yet, so it may; it reports what was held back.
    CHECK(lim.allow("id4", 5060, n) && n == 2);
    CHECK(lim.allow("id5", 5060, n) && n == 1);
}

static void testBoundedMemory() {
    LogLimiter lim(60, 4, 1000);
    unsigned long n = 0;
    for (int i = 0; i < 100; i++) lim.allow("k" + std::to_string(i), 7000 + i, n);
    CHECK(lim.size() == 4);
    // The most recently seen keys are the ones kept: k99 is still held back.
    CHECK(!lim.allow("k99", 7100, n));
    CHECK(lim.size() == 4);
    // k0 was forgotten, so it writes again at once.
    CHECK(lim.allow("k0", 7100, n) && n == 0);
    CHECK(lim.size() == 4);
}

int main() {
    testLogSafe();
    testOncePerKeyPerWindow();
    testCapOverAllKeys();
    testBoundedMemory();
    return finish("log_safe_test");
}
