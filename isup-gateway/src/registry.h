// Devices that have registered over ISUP, and the CMS listener that registers them.
#pragma once
#include <map>
#include <mutex>
#include <string>
#include <vector>
#include "config.h"

struct DeviceEntry {
    std::string deviceId;
    long userId;
    std::string remoteIp;
    long long onlineSince;   // unix seconds
    std::string serial;      // the device's serial number, as sent at registration (may be "")
};

class Registry {
public:
    void online(const std::string& id, long userId, const std::string& ip, const std::string& serial = "");
    void offline(long userId);
    // userId for a device, or -1 when it is not connected.
    long userIdOf(const std::string& id) const;
    // Device ID of the connected device with this serial, or "" (alarms carry only the serial).
    std::string idOfSerial(const std::string& serial) const;
    std::vector<DeviceEntry> list() const;

private:
    mutable std::mutex mu_;
    std::map<std::string, DeviceEntry> byId_;
};

// Each recorder's own ISUP key, handed over by NVR Viewer (PUT /devices/keys). A recorder
// registers with its own key; one without a key here may use the shared ISUP_KEY, when set.
class KeyStore {
public:
    void replace(std::map<std::string, std::string> keys);
    bool find(const std::string& id, std::string& key) const;
    size_t size() const;

private:
    mutable std::mutex mu_;
    std::map<std::string, std::string> keys_;
};

// Starts listening for device registrations. Returns the listen handle, or -1.
long startCms(const Config& cfg, Registry* registry, const KeyStore* keys);
void stopCms(long handle);
