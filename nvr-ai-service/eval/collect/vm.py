"""Reach the NVR app on the AWS VM through our own SSH port-forward (no Basic Auth password needed).

The app listens on 8787 only inside the VM's compose network, so we forward a local port to the
nvr-viewer container's address on that network. Nothing on the VM is changed: the only remote
commands are `docker inspect` (to learn the container's address) and `df` (to watch free disk).

Everything this package writes (footage, frames, state, logs) goes under nvr-lab-testset/collect/,
which is outside every project folder and never committed.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parents[3]                 # ...\New folder
OUT = ROOT / 'nvr-lab-testset' / 'collect'
FRAMES = OUT / 'frames'
CLIPS = OUT / 'clips'
STATE = OUT / 'state'

SSH_KEY = Path.home() / '.ssh' / 'poc.pem'
VM = 'ubuntu@3.110.37.141'
APP_PORT = 8787
CONTAINER = 'nvr-viewer'
BASE_PATH = '/nvr/api'
HIK = '69ad3db5'                                           # Hikvision DS-7632NI-K2 over ISUP
CPPLUS = '8bf6a946'                                        # CP Plus NVR001 over Auto Connect
IST = timezone(timedelta(hours=5, minutes=30))             # both recorders' clocks run on IST
SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=30',
            '-o', 'ServerAliveCountMax=4', '-i', str(SSH_KEY)]
NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
REQUEST_TIMEOUT_S = 60


def log(path: Path, *parts) -> None:
    """One line to stdout and to the run's log file, with a UTC time."""
    line = f"{datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')} " + ' '.join(str(p) for p in parts)
    print(line, flush=True)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a', encoding='utf-8') as fh:
        fh.write(line + '\n')


def ssh(command: str, timeout: int = 60) -> str:
    """Runs one read-only command on the VM and returns its stdout."""
    done = subprocess.run(['ssh', *SSH_OPTS, VM, command], capture_output=True, text=True, timeout=timeout,
                          creationflags=NO_WINDOW)
    if done.returncode != 0:
        raise RuntimeError(f'ssh failed ({done.returncode}): {done.stderr.strip()[:300]}')
    return done.stdout


def vm_free_bytes() -> int:
    return int(ssh('df --output=avail -B1 / | tail -1').strip())


def clock_to_epoch_ms(clock: datetime) -> int:
    """A recorder clock time (naive, IST) as ms since the epoch."""
    return int(clock.replace(tzinfo=IST).timestamp() * 1000)


def stamp_of(epoch_ms: int) -> str:
    """The frame-name stamp sample_frames.py uses: IST, YYYYMMDD-HHMMSS-mmm."""
    return datetime.fromtimestamp(epoch_ms / 1000, IST).strftime('%Y%m%d-%H%M%S-%f')[:-3]


class Tunnel:
    """ssh -L 127.0.0.1:<port> -> nvr-viewer:8787 on the VM's compose network, restarted on demand."""

    def __init__(self, port: int):
        self.port = port
        self.proc: subprocess.Popen | None = None

    @property
    def base(self) -> str:
        return f'http://127.0.0.1:{self.port}{BASE_PATH}'

    def start(self) -> None:
        self.close()
        address = ssh("sudo docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "
                      + CONTAINER).split()
        if not address:
            raise RuntimeError('nvr-viewer has no network address (is it running?)')
        self.proc = subprocess.Popen(
            ['ssh', *SSH_OPTS, '-o', 'ExitOnForwardFailure=yes', '-N',
             '-L', f'127.0.0.1:{self.port}:{address[0]}:{APP_PORT}', VM],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=NO_WINDOW)
        deadline = time.time() + 30
        while time.time() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(f'ssh tunnel exited with {self.proc.returncode}')
            try:
                if requests.get(f'{self.base}/status', timeout=5).ok:
                    return
            except requests.RequestException:
                pass
            time.sleep(1)
        raise RuntimeError('the app did not answer through the tunnel')

    def close(self) -> None:
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        self.proc = None


class ApiError(RuntimeError):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(f'{status} {code}: {message}')
        self.status, self.code = status, code


class Api:
    """The app's JSON API ({success, data, error}) over the tunnel; one tunnel restart per failed call."""

    def __init__(self, port: int):
        self.tunnel = Tunnel(port)
        self.session = requests.Session()

    def __enter__(self):
        self.tunnel.start()
        return self

    def __exit__(self, *exc):
        self.tunnel.close()

    def _call(self, method: str, path: str, **kw) -> requests.Response:
        for attempt in (1, 2):
            try:
                return self.session.request(method, self.tunnel.base + path, timeout=REQUEST_TIMEOUT_S, **kw)
            except requests.ConnectionError:
                if attempt == 2:
                    raise
                self.tunnel.start()
        raise AssertionError('unreachable')

    def json(self, method: str, path: str, body: dict | None = None):
        kw = {'json': body} if body is not None else {}
        res = self._call(method, path, **kw)
        try:
            doc = res.json()
        except ValueError:
            raise ApiError(res.status_code, 'NOT_JSON', res.text[:200]) from None
        if not doc.get('success'):
            err = doc.get('error') or {}
            if isinstance(err, str):
                err = {'message': err}
            raise ApiError(res.status_code, str(err.get('code', '?')), str(err.get('message', ''))[:300])
        return doc['data']

    def raw(self, path: str) -> requests.Response:
        return self._call('GET', path)

    def download(self, path: str, dest: Path) -> int:
        """Streams a file to dest (via a .part name); returns its size."""
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_name(dest.name + '.part')
        with self._call('GET', path, stream=True) as res:
            if res.status_code != 200:
                raise ApiError(res.status_code, 'DOWNLOAD', res.text[:200])
            with tmp.open('wb') as fh:
                for chunk in res.iter_content(1 << 16):
                    fh.write(chunk)
        tmp.replace(dest)
        return dest.stat().st_size

    def health(self, nvr: str) -> str:
        try:
            return str(self.json('GET', f'/nvrs/{nvr}/health').get('status'))
        except (ApiError, requests.RequestException) as err:
            return f'error: {err}'

    def cameras(self, nvr: str) -> list[dict]:
        return self.json('GET', f'/nvrs/{nvr}/cameras')['cameras']


def slugify(text: str) -> str:
    out = ''.join(ch.lower() if ch.isalnum() else '-' for ch in text)
    return '-'.join(p for p in out.split('-') if p)


def camera_map(api: Api, nvr: str, prefix: str = '') -> dict[str, dict]:
    """'<nvr>:<cameraNo>' -> {name, slug, online, main}; duplicated names get the camera number."""
    cams = api.cameras(nvr)
    names = [c['name'] for c in cams]
    out = {}
    for c in cams:
        slug = prefix + slugify(c['name'])
        if names.count(c['name']) > 1:
            slug = f"{slug}-{c['cameraNo']}"
        out[f"{nvr}:{c['cameraNo']}"] = {'name': c['name'], 'slug': slug, 'online': bool(c.get('online')),
                                         'main': (c.get('main') or {}).get('id')}
    return out


def save_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + '.tmp')
    tmp.write_text(json.dumps(data, indent=1), encoding='utf-8')
    tmp.replace(path)


def load_json(path: Path):
    return json.loads(Path(path).read_text(encoding='utf-8'))


def append_jsonl(path: Path, record: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a', encoding='utf-8') as fh:
        fh.write(json.dumps(record) + '\n')


def read_jsonl(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines() if line.strip()]


def write_pid(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(str(os.getpid()), encoding='utf-8')


def stop_requested(stop_file: Path) -> bool:
    return stop_file.exists()


if sys.platform == 'win32':
    # Windows consoles default to a legacy code page; camera names are ASCII but be safe.
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except (AttributeError, ValueError):
        pass
