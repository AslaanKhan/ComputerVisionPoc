"""E-V7: licensed Dahua NetSDK as the auto-register PLATFORM, on loopback only, to observe how it
does recordings search, playback (pause/speed/seek), download and talk over Auto Connect.

Same harness as ev6/sdk_platform6.py: ListenServer on 127.0.0.1:<port> (never 7000, never a LAN
address). When the fake recorder registers, log in with SERVER_CONN using DUMMY credentials (the
fake accepts anything), then run one ACTION. We only call public NetSDK functions and watch the
traffic in the fake; nothing is decompiled. The SDK's own log goes to ./sdk_log/.

Usage: python sdk_platform7.py <action> [port=17000]
  action: query | find | play | download | dlfile | talk
Env also: PLAY_CH (0-based channel, default 0), PLAY_STEPS (comma list of step indexes), TALK_SEND=1 (send 3 silent buffers)
Env: TLS=0..4 (emTLSCap, default 0), WAIT_MS (SDK wait time, default 4000)
"""
import os
import sys
import threading
import time
from ctypes import (sizeof, c_char_p, c_void_p, c_int, c_uint, c_double, c_char, cast, string_at,
                    byref, memset, addressof)

from NetSDK.NetSDK import NetClient
from NetSDK.SDK_Callback import (fDisConnect, fServiceCallBack, fDownLoadPosCallBack, fDataCallBack,
                                 fTimeDownLoadPosCallBack, pfAudioDataCallBack)
from NetSDK.SDK_Enum import EM_LOGIN_SPAC_CAP_TYPE, EM_QUERY_RECORD_TYPE, EM_FILE_QUERY_TYPE
from NetSDK.SDK_Struct import (LOG_SET_PRINT_INFO, NET_IN_LOGIN_WITH_HIGHLEVEL_SECURITY,
                               NET_OUT_LOGIN_WITH_HIGHLEVEL_SECURITY, C_LLONG, NET_TIME,
                               NET_IN_PLAY_BACK_BY_TIME_INFO, NET_OUT_PLAY_BACK_BY_TIME_INFO,
                               NET_IN_MEDIA_QUERY_FILE, NET_OUT_MEDIA_QUERY_FILE)

LISTEN_IP = "127.0.0.1"
ACTION = sys.argv[1] if len(sys.argv) > 1 else "query"
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 17000
WAIT_MS = int(os.environ.get("WAIT_MS", "4000"))
HERE = os.path.dirname(os.path.abspath(__file__))
assert PORT != 7000 and LISTEN_IP == "127.0.0.1", "isolation rule"
# A fixed past day, so runs are comparable. The fake answers with made-up files on that day.
DAY = (2026, 12, 20)


def say(msg):
    print(f"[{time.strftime('%H:%M:%S')}.{int(time.time() * 1000) % 1000:03d}] {msg}", flush=True)


sdk = NetClient()
raw = sdk.sdk  # the ctypes DLL handle, for public functions the wrapper does not cover
registered = threading.Event()
reg_info = {}
stats = {"pos": 0, "data_bytes": 0, "data_calls": 0, "data_types": {}, "audio_bytes": 0}


def err():
    return f"lastError=0x{sdk.GetLastError() & 0xFFFFFFFF:08x} {sdk.GetLastErrorMessage()}"


def marker(text):
    """A marker line both here and (by timestamp) in the fake's log, so steps can be matched."""
    say(f"===== STEP: {text} =====")


def on_disconnect(login_id, ip, port, user):
    say(f"SDK disconnect callback login={login_id} {ip}:{port}")


def on_service(handle, p_ip, w_port, command, p_param, param_len, user):
    ip = p_ip.decode() if p_ip else ""
    detail = string_at(p_param, param_len).split(b"\0")[0].decode("latin1", "replace") if p_param and param_len else ""
    say(f"ListenServer callback: cmd={command} from {ip}:{w_port} param={detail!r} len={param_len}")
    if command == 1 and not registered.is_set():
        reg_info.update(ip=ip, port=w_port, serial=detail)
        registered.set()
    return 0


def on_pos(handle, total, done, user):
    stats["pos"] += 1
    if stats["pos"] <= 5 or done in (0xFFFFFFFF, 0xFFFFFFFE):
        say(f"  pos callback total={total} done={done}")


def on_data(handle, data_type, buf, size, user):
    stats["data_bytes"] += size
    stats["data_calls"] += 1
    stats["data_types"][data_type] = stats["data_types"].get(data_type, 0) + 1
    return 1


def on_time_pos(handle, total, done, index, recinfo, user):
    stats["pos"] += 1
    if stats["pos"] <= 5:
        say(f"  time-pos callback total={total} done={done} index={index}")


def on_audio(handle, buf, size, flag, user):
    stats["audio_bytes"] += size


cb_disc = fDisConnect(on_disconnect)
cb_service = fServiceCallBack(on_service)
cb_pos = fDownLoadPosCallBack(on_pos)
cb_data = fDataCallBack(on_data)
cb_time_pos = fTimeDownLoadPosCallBack(on_time_pos)
cb_audio = pfAudioDataCallBack(on_audio)


def t(h, m, s, day=DAY):
    x = NET_TIME()
    x.dwYear, x.dwMonth, x.dwDay = day
    x.dwHour, x.dwMinute, x.dwSecond = h, m, s
    return x


def act_query(login):
    marker("CLIENT_QueryRecordFile ch0 type ALL 00:00-23:59")
    ok, count, infos = sdk.QueryRecordFile(login, 0, int(EM_QUERY_RECORD_TYPE.ALL), t(0, 0, 0), t(23, 59, 59), None, WAIT_MS, False)
    say(f"QueryRecordFile -> ok={ok} count={count} {err()}")
    for i in range(min(count or 0, 5)):
        r = infos[i]
        say(f"  file {i}: ch={r.ch} name={r.filename!r} size={r.size}KB type={r.nRecordFileType} rec={r.bRecType} "
            f"{r.starttime.dwHour:02d}:{r.starttime.dwMinute:02d}:{r.starttime.dwSecond:02d}-"
            f"{r.endtime.dwHour:02d}:{r.endtime.dwMinute:02d}:{r.endtime.dwSecond:02d} drive={r.driveno} cluster={r.startcluster}")
    marker("CLIENT_QueryRecordFile ch0 type MOTION_DETECT 00:00-23:59")
    ok, count, _ = sdk.QueryRecordFile(login, 0, int(EM_QUERY_RECORD_TYPE.MOTION_DETECT), t(0, 0, 0), t(23, 59, 59), None, WAIT_MS, False)
    say(f"QueryRecordFile(motion) -> ok={ok} count={count} {err()}")


def act_find(login):
    q = NET_IN_MEDIA_QUERY_FILE()
    q.dwSize = sizeof(NET_IN_MEDIA_QUERY_FILE)
    q.nMediaType = 2  # dav
    q.nChannelID = 0
    q.stuStartTime = t(0, 0, 0)
    q.stuEndTime = t(23, 59, 59)
    q.byVideoStream = 1  # main
    marker("CLIENT_FindFileEx FILE_QUERY_FILE ch0 dav main 00:00-23:59")
    h = sdk.FindFileEx(login, int(EM_FILE_QUERY_TYPE.FILE_QUERY_FILE), q, c_char(0), WAIT_MS)
    say(f"FindFileEx -> {h} {err()}")
    if not h:
        return
    total = c_int(0)
    marker("CLIENT_GetTotalFileCount")
    ok = raw.CLIENT_GetTotalFileCount(C_LLONG(h), byref(total), None, WAIT_MS)
    say(f"GetTotalFileCount -> ok={ok} total={total.value} {err()}")
    out = (NET_OUT_MEDIA_QUERY_FILE * 4)()
    for o in out:
        o.dwSize = sizeof(NET_OUT_MEDIA_QUERY_FILE)
    for page in range(2):
        marker(f"CLIENT_FindNextFileEx page {page} (4 per page)")
        n = raw.CLIENT_FindNextFileEx(C_LLONG(h), 4, out, sizeof(out), None, WAIT_MS)
        say(f"FindNextFileEx -> {n} {err()}")
        for i in range(max(0, min(n, 4))):
            o = out[i]
            say(f"  file {i}: ch={o.nChannelID} path={o.szFilePath!r} size={o.nFileSizeEx} type={o.byFileType} stream={o.byVideoStream} "
                f"{o.stuStartTime.dwHour:02d}:{o.stuStartTime.dwMinute:02d}:{o.stuStartTime.dwSecond:02d}-"
                f"{o.stuEndTime.dwHour:02d}:{o.stuEndTime.dwMinute:02d}:{o.stuEndTime.dwSecond:02d} flags={list(o.emFalgLists[:o.nFalgCount])}")
        if n < 4:
            break
    marker("CLIENT_FindCloseEx")
    say(f"FindCloseEx -> {sdk.FindCloseEx(h)} {err()}")


def act_play(login):
    p = NET_IN_PLAY_BACK_BY_TIME_INFO()
    p.stStartTime = t(10, 0, 0)
    p.stStopTime = t(10, 30, 0)
    p.hWnd = 0
    p.cbDownLoadPos = cb_pos
    p.fDownLoadDataCallBack = cb_data
    p.nPlayDirection = 0
    p.nWaittime = WAIT_MS
    out = NET_OUT_PLAY_BACK_BY_TIME_INFO()
    ch = int(os.environ.get("PLAY_CH", "0"))
    marker(f"CLIENT_PlayBackByTimeEx2 ch{ch} 10:00:00-10:30:00")
    h = sdk.PlayBackByTimeEx2(login, ch, p, out)
    say(f"PlayBackByTimeEx2 -> {h} {err()}")
    if not h:
        return
    time.sleep(3)
    say(f"  data so far: {stats}")
    steps = [
        ("CLIENT_PausePlayBack(1) pause", lambda: sdk.PausePlayBack(h, 1)),
        ("CLIENT_PausePlayBack(0) resume", lambda: sdk.PausePlayBack(h, 0)),
        ("CLIENT_FastPlayBack (x2)", lambda: sdk.FastPlayBack(h)),
        ("CLIENT_FastPlayBack (x4)", lambda: sdk.FastPlayBack(h)),
        ("CLIENT_NormalPlayBack", lambda: sdk.NormalPlayBack(h)),
        ("CLIENT_SlowPlayBack (x1/2)", lambda: sdk.SlowPlayBack(h)),
        ("CLIENT_NormalPlayBack", lambda: sdk.NormalPlayBack(h)),
        ("CLIENT_SetPlayBackSpeedEx(2.0)", lambda: sdk.SetPlayBackSpeedEx(h, 2.0)),
        ("CLIENT_SetPlayBackSpeedEx(1.0)", lambda: sdk.SetPlayBackSpeedEx(h, 1.0)),
        ("CLIENT_SeekPlayBack offsettime=600 s", lambda: raw.CLIENT_SeekPlayBack(C_LLONG(h), c_uint(600), c_uint(0xFFFFFFFF))),
        ("CLIENT_PlayBackControlDirection(backward=1)", lambda: raw.CLIENT_PlayBackControlDirection(C_LLONG(h), c_int(1))),
        ("CLIENT_PlayBackControlDirection(backward=0)", lambda: raw.CLIENT_PlayBackControlDirection(C_LLONG(h), c_int(0))),
    ]
    only = os.environ.get("PLAY_STEPS")  # optional comma list of indexes
    for i, (name, fn) in enumerate(steps):
        if only and str(i) not in only.split(","):
            continue
        marker(name)
        say(f"{name} -> {fn()} {err()}")
        time.sleep(2)
    say(f"  data so far: {stats}")
    marker("CLIENT_StopPlayBack")
    say(f"StopPlayBack -> {sdk.StopPlayBack(h)} {err()}")
    time.sleep(1)


def act_download(login):
    path = os.path.join(HERE, "out", "download_test.dav")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    marker("CLIENT_DownloadByTimeEx ch0 type ALL 10:00:00-10:05:00")
    h = sdk.DownloadByTimeEx(login, 0, int(EM_QUERY_RECORD_TYPE.ALL), t(10, 0, 0), t(10, 5, 0), path, cb_time_pos, 0, cb_data, 0)
    say(f"DownloadByTimeEx -> {h} {err()}")
    if not h:
        return
    time.sleep(6)
    say(f"  data so far: {stats}")
    marker("CLIENT_StopDownload")
    say(f"StopDownload -> {sdk.StopDownload(h)} {err()}")
    time.sleep(1)


def act_talk(login):
    marker("CLIENT_StartTalkEx")
    h = sdk.StartTalkEx(login, cb_audio, 0)
    say(f"StartTalkEx -> {h} {err()}")
    if not h:
        return
    if os.environ.get("TALK_SEND") == "1":
        # A few buffers of silence, to see how the SDK frames outgoing talk audio on the wire.
        silence = (c_char * 320)()
        for i in range(3):
            marker(f"CLIENT_TalkSendData 320 B silence #{i}")
            say(f"TalkSendData -> {raw.CLIENT_TalkSendData(C_LLONG(h), silence, 320)} {err()}")
            time.sleep(0.3)
    time.sleep(4)
    say(f"  audio bytes from device: {stats['audio_bytes']}")
    marker("CLIENT_StopTalkEx")
    say(f"StopTalkEx -> {sdk.StopTalkEx(h)} {err()}")
    time.sleep(1)


def act_dlfile(login):
    marker("CLIENT_QueryRecordFile (to get a file to download)")
    ok, count, infos = sdk.QueryRecordFile(login, 0, int(EM_QUERY_RECORD_TYPE.ALL), t(0, 0, 0), t(23, 59, 59), None, WAIT_MS, False)
    say(f"QueryRecordFile -> ok={ok} count={count} {err()}")
    if not count:
        return
    path = os.path.join(HERE, "out", "download_file_test.dav")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    marker("CLIENT_DownloadByRecordFileEx file 1 (11:00:00-11:10:00)")
    raw.CLIENT_DownloadByRecordFileEx.restype = C_LLONG
    h = raw.CLIENT_DownloadByRecordFileEx(C_LLONG(login), byref(infos[1]), path.encode(), cb_pos, 0, cb_data, 0, None)
    say(f"DownloadByRecordFileEx -> {h} {err()}")
    if not h:
        return
    time.sleep(6)
    say(f"  data so far: {stats}")
    marker("CLIENT_StopDownload")
    say(f"StopDownload -> {sdk.StopDownload(h)} {err()}")
    time.sleep(1)


ACTIONS = {"dlfile": act_dlfile, "query": act_query, "find": act_find, "play": act_play, "download": act_download, "talk": act_talk}
assert ACTION in ACTIONS, f"unknown action {ACTION}"

sdk.InitEx(cb_disc)
log = LOG_SET_PRINT_INFO()
log.dwSize = sizeof(LOG_SET_PRINT_INFO)
log.bSetFilePath = 1
log.szLogFilePath = os.path.join(HERE, "sdk_log", "sdk_log.log").encode()
os.makedirs(os.path.join(HERE, "sdk_log"), exist_ok=True)
say(f"LogOpen -> {sdk.LogOpen(log)}")

server = sdk.ListenServer(LISTEN_IP, PORT, 1000, cb_service, 0)
server = server & 0xFFFFFFFFFFFFFFFF if server and server < 0 else server
say(f"ListenServer {LISTEN_IP}:{PORT} -> handle {server}; action={ACTION}")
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
    serial_buf = c_char_p(reg_info["serial"].encode())
    stu_in.pCapParam = cast(serial_buf, c_void_p)
    stu_out = NET_OUT_LOGIN_WITH_HIGHLEVEL_SECURITY()
    stu_out.dwSize = sizeof(NET_OUT_LOGIN_WITH_HIGHLEVEL_SECURITY)
    marker(f"Login SERVER_CONN emTLSCap={stu_in.emTLSCap}")
    login_id, dev_info, e = sdk.LoginWithHighLevelSecurity(stu_in, stu_out)
    say(f"Login -> id={login_id} err={e!r} channels={getattr(dev_info, 'nChanNum', '?')}")
    if not login_id:
        sys.exit(3)
    time.sleep(1.5)  # let the post-login burst finish, so the action's traffic stands apart
    ACTIONS[ACTION](login_id)
    say(f"final stats: {stats}")
    marker("Logout")
    sdk.Logout(login_id)
finally:
    try:
        raw.CLIENT_StopListenServer(C_LLONG(server))
    except Exception as ex:
        say(f"StopListenServer: {ex}")
    sdk.Cleanup()
    say("done")
