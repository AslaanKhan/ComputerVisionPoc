#include "snapshot.h"
#include <chrono>
#include <csignal>
#include <fcntl.h>
#include <condition_variable>
#include <cstdio>
#include <map>
#include <memory>
#include <mutex>
#include <spawn.h>
#include <sys/wait.h>
#include <thread>
#include <unistd.h>
#include "live.h"

extern char** environ;

namespace {

using Clock = std::chrono::steady_clock;
const auto IDLE_STOP = std::chrono::seconds(45);    // no requests for this long ends the pump
const auto FRESH_FOR = std::chrono::seconds(6);     // a frame this new is served at once
const auto FIRST_FRAME_WAIT = std::chrono::seconds(12);
const auto NO_DATA_STOP = std::chrono::seconds(20);  // the device stopped sending
const size_t MAX_PENDING_BYTES = 4 * 1024 * 1024;
// Snapshots always come from the sub-stream: a polled wall must not pull every camera's
// main stream over the site's uplink.
const int SUB_STREAM = 1;

struct Pump {
    std::string key, deviceId;
    std::mutex mu;
    std::condition_variable cv;
    std::string latest;                 // newest JPEG
    Clock::time_point latestAt{};
    Clock::time_point lastAsked = Clock::now();
    bool done = false;
    std::string error;
};

std::mutex g_mu;
std::map<std::string, std::shared_ptr<Pump>> g_pumps;

// Starts `ffmpeg` reading MPEG-PS on stdin and writing one JPEG per keyframe to stdout.
pid_t spawnDecoder(int& toFfmpeg, int& fromFfmpeg) {
    // O_CLOEXEC: otherwise every later ffmpeg inherits this pipe and this one never sees EOF.
    // (dup2 onto 0/1 in the child clears the flag for the ends it needs.)
    int in[2], out[2];
    if (pipe2(in, O_CLOEXEC) != 0) return -1;
    if (pipe2(out, O_CLOEXEC) != 0) { close(in[0]); close(in[1]); return -1; }
    posix_spawn_file_actions_t fa;
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_adddup2(&fa, in[0], 0);
    posix_spawn_file_actions_adddup2(&fa, out[1], 1);
    posix_spawn_file_actions_addclose(&fa, in[1]);
    posix_spawn_file_actions_addclose(&fa, out[0]);
    const char* argv[] = {"ffmpeg", "-hide_banner", "-loglevel", "fatal", "-skip_frame", "nokey",
                          "-f", "mpeg", "-i", "pipe:0", "-an", "-fps_mode", "passthrough",
                          "-q:v", "5", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1", nullptr};
    pid_t pid = -1;
    int rc = posix_spawnp(&pid, "ffmpeg", &fa, nullptr, (char* const*)argv, environ);
    posix_spawn_file_actions_destroy(&fa);
    close(in[0]);
    close(out[1]);
    if (rc != 0) { close(in[1]); close(out[0]); return -1; }
    toFfmpeg = in[1];
    fromFfmpeg = out[0];
    return pid;
}

// Splits ffmpeg's MJPEG output into whole JPEGs (FFD8 ... FFD9) and keeps the newest.
void readFrames(const std::shared_ptr<Pump>& p, int fd) {
    std::string buf;
    char tmp[65536];
    ssize_t n;
    while ((n = read(fd, tmp, sizeof(tmp))) > 0) {
        buf.append(tmp, (size_t)n);
        size_t end;
        while ((end = buf.find("\xff\xd9")) != std::string::npos) {
            size_t start = buf.rfind("\xff\xd8", end);
            if (start != std::string::npos) {
                std::lock_guard<std::mutex> lock(p->mu);
                p->latest = buf.substr(start, end + 2 - start);
                p->latestAt = Clock::now();
                p->cv.notify_all();
            }
            buf.erase(0, end + 2);
        }
        if (buf.size() > MAX_PENDING_BYTES) buf.clear();
    }
    close(fd);
}

bool idle(const std::shared_ptr<Pump>& p) {
    std::lock_guard<std::mutex> lock(p->mu);
    return Clock::now() - p->lastAsked > IDLE_STOP;
}

// Feeds the device's stream to ffmpeg until nobody is asking or the stream ends.
void runPump(Config cfg, std::shared_ptr<Pump> p, long userId, int channel) {
    std::string error;
    auto live = openLive(cfg, p->deviceId, userId, channel, SUB_STREAM, error);
    int toFfmpeg = -1, fromFfmpeg = -1;
    pid_t pid = live ? spawnDecoder(toFfmpeg, fromFfmpeg) : -1;
    if (live && pid < 0) error = "could not start the frame decoder";
    if (pid > 0) {
        std::thread reader(readFrames, p, fromFfmpeg);
        std::string chunk;
        auto lastData = Clock::now();
        while (!idle(p) && takeChunk(live, chunk, 1000)) {
            if (chunk.empty()) {
                if (Clock::now() - lastData > NO_DATA_STOP) break;
                continue;
            }
            lastData = Clock::now();
            if (write(toFfmpeg, chunk.data(), chunk.size()) < 0) break;
        }
        // Stop the device upload first, then let ffmpeg finish; kill it if it does not.
        closeLive(live);
        close(toFfmpeg);
        for (int i = 0; i < 30 && waitpid(pid, nullptr, WNOHANG) == 0; i++) usleep(100 * 1000);
        if (waitpid(pid, nullptr, WNOHANG) == 0) { kill(pid, SIGKILL); waitpid(pid, nullptr, 0); }
        reader.join();
    }
    if (live) closeLive(live);
    {
        std::lock_guard<std::mutex> lock(g_mu);
        auto it = g_pumps.find(p->key);
        if (it != g_pumps.end() && it->second == p) g_pumps.erase(it);
    }
    std::lock_guard<std::mutex> lock(p->mu);
    p->done = true;
    p->error = error.empty() ? "the camera stream ended" : error;
    p->cv.notify_all();
}

// One pump per camera (channel), whichever stream id was asked for.
std::shared_ptr<Pump> pumpFor(const Config& cfg, const std::string& deviceId, long userId, int channel) {
    std::string key = deviceId + "/" + std::to_string(channel);
    std::lock_guard<std::mutex> lock(g_mu);
    auto it = g_pumps.find(key);
    if (it != g_pumps.end()) return it->second;
    auto p = std::make_shared<Pump>();
    p->key = key;
    p->deviceId = deviceId;
    g_pumps[key] = p;
    std::thread(runPump, cfg, p, userId, channel).detach();
    return p;
}

}  // namespace

bool getSnapshot(const Config& cfg, const std::string& deviceId, long userId, int streamId,
                 std::string& jpeg, std::string& error) {
    auto p = pumpFor(cfg, deviceId, userId, streamId / 100);
    std::unique_lock<std::mutex> lock(p->mu);
    p->lastAsked = Clock::now();
    auto fresh = [&] { return !p->latest.empty() && Clock::now() - p->latestAt < FRESH_FOR; };
    p->cv.wait_for(lock, FIRST_FRAME_WAIT, [&] { return p->done || fresh(); });
    if (!p->latest.empty()) { jpeg = p->latest; return true; }
    error = p->done ? p->error : "no picture from the camera yet";
    return false;
}
