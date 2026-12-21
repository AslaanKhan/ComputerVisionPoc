"""Talk to the running service with the token from run/session.json.

    python -I ctl.py status          everything the service reports (JSON)
    python -I ctl.py wait [SECONDS]  wait until every engine is ready (exit 1 if any failed or time ran out)
    python -I ctl.py warmup [MODEL...]
"""
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from nvr_ai.client import Client, read_session  # noqa: E402


def main(argv: list[str]) -> int:
    cmd = argv[1] if len(argv) > 1 else 'status'
    try:
        session = read_session()
    except FileNotFoundError:
        print('The service is not running (no run/session.json).', file=sys.stderr)
        return 1
    with Client(session['url'], session['token']) as c:
        if cmd == 'status':
            print(json.dumps(c.status(), indent=1))
        elif cmd == 'warmup':
            print(json.dumps(c.call({'type': 'warmup', 'models': argv[2:] or None}), indent=1))
        elif cmd == 'wait':
            limit = time.monotonic() + (float(argv[2]) if len(argv) > 2 else 1800)
            while time.monotonic() < limit:
                p = c.status()['progress']
                print(f"\rengines ready {p['ready']}/{p['total']} (failed {p['failed']})", end='', flush=True)
                if p['ready'] + p['failed'] == p['total']:
                    print()
                    return 0 if p['failed'] == 0 else 1
                time.sleep(2)
            print('\ntime ran out')
            return 1
        else:
            print(__doc__)
            return 2
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
