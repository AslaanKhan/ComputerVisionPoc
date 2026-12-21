#include "isapi.h"
#include <cstdlib>
#include <cstring>
#include <memory>
#include "HCISUPPublic.h"
#include "HCISUPCMS.h"

namespace {
const size_t ISAPI_OUT_BYTES = 4 * 1024 * 1024;
const DWORD ISAPI_TIMEOUT_MS = 10000;
}  // namespace

bool isapiRequest(long userId, const std::string& method, const std::string& pathAndQuery, const std::string& in,
                  std::string& body, std::string& error) {
    std::string line = method + " " + pathAndQuery;
    std::unique_ptr<char[]> out(new char[ISAPI_OUT_BYTES]());
    NET_EHOME_PTXML_PARAM p;
    memset(&p, 0, sizeof(p));
    p.pRequestUrl = (void*)line.c_str();
    p.dwRequestUrlLen = (DWORD)line.size();
    if (!in.empty()) {
        p.pInBuffer = (void*)in.data();
        p.dwInSize = (DWORD)in.size();
    }
    p.pOutBuffer = out.get();
    p.dwOutSize = (DWORD)ISAPI_OUT_BYTES;
    p.dwRecvTimeOut = ISAPI_TIMEOUT_MS;
    if (!NET_ECMS_ISAPIPassThrough(userId, &p)) {
        error = "device request failed, error " + std::to_string(NET_ECMS_GetLastError());
        return false;
    }
    // Some SDK builds leave dwReturnedXMLLen at 0 for text answers; measure the buffer then.
    size_t n = p.dwReturnedXMLLen ? p.dwReturnedXMLLen : strnlen(out.get(), ISAPI_OUT_BYTES);
    if (n > ISAPI_OUT_BYTES) n = ISAPI_OUT_BYTES;
    body.assign(out.get(), n);
    return true;
}

// The device's ISAPI ResponseStatus (always sent in a success reply) as an HTTP status, so
// callers can treat the tunnel like a direct ISAPI connection.
int statusFromBody(const std::string& body) {
    if (body.find("<ResponseStatus") == std::string::npos) return 200;
    size_t at = body.find("<statusCode>");
    if (at == std::string::npos) return 200;
    int code = std::atoi(body.c_str() + at + 12);
    switch (code) {
        case 0: case 1: case 7: return 200;            // OK, or OK and rebooting
        case 2: return 429;                             // device busy
        case 3: return 500;                             // device error
        case 4:                                         // invalid operation
            return body.find("notSupport") != std::string::npos ? 404 : 403;
        case 5: case 6: return 400;                     // invalid XML
        default: return 502;
    }
}
