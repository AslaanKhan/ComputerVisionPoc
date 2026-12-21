// ISAPI requests tunnelled over a recorder's ISUP session (NET_ECMS_ISAPIPassThrough).
#pragma once
#include <string>

// Sends "<method> <pathAndQuery>" with an optional body. True with the device's answer in
// `body`; false with `error` when the SDK call fails (the device did not answer).
bool isapiRequest(long userId, const std::string& method, const std::string& pathAndQuery, const std::string& in,
                  std::string& body, std::string& error);

// Maps the ISAPI ResponseStatus a device returns inside HTTP 200 to an HTTP status.
int statusFromBody(const std::string& body);
