"""Commands: serve (offline) and download (the only one that goes online)."""

import argparse
import logging
import os
import sys


def main() -> int:
    parser = argparse.ArgumentParser(prog="pii_twin_recognizer")
    commands = parser.add_subparsers(dest="command", required=True)
    serve = commands.add_parser("serve", help="start the HTTP service, offline")
    serve.add_argument("--host", default="0.0.0.0")
    serve.add_argument("--port", type=int, default=8000)
    commands.add_parser("download", help="fetch the configured models into the model volume")
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    # Presidio and the HTTP client log every request at info level.
    for name in ("presidio-analyzer", "httpx", "httpx2"):
        logging.getLogger(name).setLevel(logging.WARNING)
    path = os.environ.get("PII_TWIN_CONFIG", "/config/models.yaml")

    if args.command == "download":
        # Read by huggingface_hub at import time, so it is set before the first import.
        os.environ["HF_HUB_OFFLINE"] = "0"
        os.environ["TRANSFORMERS_OFFLINE"] = "0"
        return run_download(path)
    return run_serve(path, args.host, args.port)


def run_download(path: str) -> int:
    from .config import load_config
    from .models import NerModel, download

    log = logging.getLogger("pii_twin_recognizer")
    try:
        config = load_config(path)
        for spec in config.models:
            download(spec)
            NerModel.load(spec)
    except Exception as error:
        log.error("Download failed: %s", error)
        return 1
    log.info("Models ready: %d", len(config.models))
    return 0


def run_serve(path: str, host: str, port: int) -> int:
    import uvicorn

    from .analyzer import Analyzer
    from .app import DEFAULT_MAX_CHARS, create_app
    from .config import load_config

    # Two workers by default: one for the job's notes, one free for the question of a user who is waiting.
    settings = {"PII_TWIN_MAX_CHARS": str(DEFAULT_MAX_CHARS), "PII_TWIN_WORKERS": "2"}
    for name, default in settings.items():
        raw = os.environ.get(name, default)
        if not raw.isdigit() or int(raw) < 1:
            logging.getLogger("pii_twin_recognizer").error("%s must be a positive integer, got %r", name, raw)
            return 1
        settings[name] = raw
    workers = int(settings["PII_TWIN_WORKERS"])
    app = create_app(lambda: Analyzer.from_config(load_config(path), workers), max_chars=int(settings["PII_TWIN_MAX_CHARS"]))
    uvicorn.run(app, host=host, port=port, log_config=None)
    return 0


if __name__ == "__main__":
    sys.exit(main())
