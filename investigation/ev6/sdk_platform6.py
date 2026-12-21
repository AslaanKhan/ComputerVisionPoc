"""E-V6 (copy of E-V4 + emTLSCap from env TLS=0..4): licensed Dahua NetSDK as the auto-register PLATFORM, on loopback only.

ListenServer on 127.0.0.1:<port> (never 7000, never a LAN address). When the fake recorder
registers, log in with SERVER_CONN using DUMMY credentials (the fake accepts anything), then
RealPlayEx and count media bytes. The SDK's own log goes to ev4/sdk_log/.
Usage: python sdk_platform.py [port=17000] [seconds=40] [rtype=0]
"""
import os
import sys
import threading
import time
from ctypes import sizeof, c_char_p, c_void_p, cast, string_at

from NetSDK.NetSDK import NetClient
from NetSDK.SDK_Callback import fDisConnect, fServiceCallBack, fRealDataCallBackEx2
from NetSDK.SDK_Enum import EM_LOGIN_SPAC_CAP_TYPE, EM_REALDATA_FLAG, SDK_RealPlayType
from NetSDK.SDK_Struct import (LOG_SET_PRINT_INFO, NET_IN_LOGIN_WITH_HIGHLEVEL_SECURITY,
                               NET_OUT_LOGIN_WITH_HIGHLEVEL_SECURITY, C_LLONG)

LISTEN_IP = "127.0.0.1"
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 17000
SECONDS = int(sys.argv[2]) if len(sys.argv) > 2 else 40
RTYPE = int(sys.argv[3]) if len(sys.argv) > 3 else 0
HERE = os.path.dirname(os.path.abspath(__file__))
assert PORT != 7000 and LISTEN_IP == "127.0.0.1", "isolation rule"


def say(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


sdk = NetClient()
registered = threading.Event()
reg_info = {}
media = {"bytes": 0, "calls": 0, "types": {}}


def on_disconnect(login_id, ip, port, user):
    say(f"SDK disconnect callback login={login_id} {ip}:{port}")


def on_service(handle, p_ip, w_port, command, p_param, param_len, user):
    ip = p_ip.decode() if p_ip else ""
    detail = ""
    if p_param and param_len:
        detail = string_at(p_param, param_len).split(b"\0")[0].decode("latin1", "replace")
    say(f"ListenServer callback: cmd={command} from {ip}:{w_port} param={detail!r} len={param_len}")
    if p_param and param_len > 64:
        raw = string_at(p_param, param_len)
        open(os.path.join(HERE, f"cb_cmd{command}.bin"), "wb").write(raw)
        say(f"  raw param saved; non-zero spans: {[(m.start(), m.group().hex()[:80]) for m in __import__('re').finditer(rb'[^\0]+', raw)][:20]}")
    if command == 1 and not registered.is_set():
        reg_info.update(ip=ip, port=w_port, serial=detail)
        registered.set()
    return 0


def on_data(play_handle, data_type, buf, size, param, user):
    media["bytes"] += size
    media["calls"] += 1
    media["types"][data_type] = media["types"].get(data_type, 0) + 1


cb_disc = fDisConnect(on_disconnect)
cb_service = fServiceCallBack(on_service)
cb_data = fRealDataCallBackEx2(on_data)

sdk.InitEx(cb_disc)
log = LOG_SET_PRINT_INFO()
log.dwSize = sizeof(LOG_SET_PRINT_INFO)
log.bSetFilePath = 1
log.szLogFilePath = os.path.join(HERE, "sdk_log", "sdk_log.log").encode()
os.makedirs(os.path.join(HERE, "sdk_log"), exist_ok=True)
say(f"LogOpen -> {sdk.LogOpen(log)}")

server = sdk.ListenServer(LISTEN_IP, PORT, 1000, cb_service, 0)
server = server & 0xFFFFFFFFFFFFFFFF if server and server < 0 else server
say(f"ListenServer {LISTEN_IP}:{PORT} -> handle {server}")
if not server:
    sdk.Cleanup()
    sys.exit(1)

try:
    if not registered.wait(30):
        say("no registration within 30 s")
        sys.exit(2)
    stu_in = NET_IN_LOGIN_WITH_HIGHLEVEL_SECURITY()
    stu_in.dwSize = sizeof(NET_IN_LOGIN_WITH_HIGHLEVEL_SECURITY)
    stu_in.szIP = reg_info["ip"].encode()
    stu_in.nPort = reg_info["port"]
    stu_in.szUserName = b"fakeuser"      # dummy: the fake recorder accepts any hash
    stu_in.szPassword = b"fakepass1234"  # dummy, not a real credential
    stu_in.emSpecCap = EM_LOGIN_SPAC_CAP_TYPE.SERVER_CONN
    stu_in.emTLSCap = int(os.environ.get("TLS", "0"))
    say(f"emTLSCap={stu_in.emTLSCap}")
    CAP_MODE = os.environ.get("CAP_MODE", "none")
    serial_buf = c_char_p(reg_info["serial"].encode())
    stu_in.pCapParam = cast(serial_buf, c_void_p) if CAP_MODE == "serial" else None
    say(f"pCapParam mode={CAP_MODE}")
    stu_out = NET_OUT_LOGIN_WITH_HIGHLEVEL_SECURITY()
    stu_out.dwSize = sizeof(NET_OUT_LOGIN_WITH_HIGHLEVEL_SECURITY)
    say(f"Login SERVER_CONN to {reg_info}")
    login_id, dev_info, err = sdk.LoginWithHighLevelSecurity(stu_in, stu_out)
    say(f"Login -> id={login_id} err={err!r} channels={getattr(dev_info, 'nChanNum', '?')}")
    if not login_id:
        sys.exit(3)
    say(f"RealPlayEx channel 0 rtype {RTYPE}")
    play = sdk.RealPlayEx(login_id, 0, 0, RTYPE)
    say(f"RealPlayEx -> {play} lastError={sdk.GetLastError() if hasattr(sdk, 'GetLastError') else '?'} {sdk.GetLastErrorMessage()}")
    if play:
        sdk.SetRealDataCallBackEx2(play, cb_data, None, EM_REALDATA_FLAG.RAW_DATA)
        for _ in range(SECONDS):
            time.sleep(1)
        say(f"media: {media}")
        say(f"StopRealPlayEx -> {sdk.StopRealPlayEx(play)}")
    sdk.Logout(login_id)
finally:
    try:
        sdk.sdk.CLIENT_StopListenServer(C_LLONG(server))
    except Exception as e:
        say(f"StopListenServer: {e}")
    sdk.Cleanup()
    say("done")
