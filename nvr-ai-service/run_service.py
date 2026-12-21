"""Entry point: python -I run_service.py   (start.ps1 runs this; settings come from NVR_AI_* variables)."""
import asyncio
import logging
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # -I leaves this folder off sys.path

from nvr_ai import config  # noqa: E402
from nvr_ai.app import run, setup_logging  # noqa: E402


def main() -> None:
    try:
        cfg = config.from_env()
    except ValueError as err:
        print(f'nvr-ai-service: {err}', file=sys.stderr)
        sys.exit(2)
    setup_logging(cfg.log_dir, console='--quiet' not in sys.argv)
    code = asyncio.run(run(cfg))
    logging.shutdown()
    # Leave without waiting for an engine build still running in native code (nothing is half-written:
    # ONNX Runtime writes an engine file only once its build has finished).
    os._exit(code)


if __name__ == '__main__':
    main()
