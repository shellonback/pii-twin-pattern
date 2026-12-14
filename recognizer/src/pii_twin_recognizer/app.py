"""HTTP API of the recognizer: analyze and health."""

import logging
import time
from collections.abc import Callable
from contextlib import asynccontextmanager
from typing import Literal

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

from .analyzer import Analyzer

log = logging.getLogger("pii_twin_recognizer")

# Longest text accepted, in characters: one huge text must not keep the models busy for minutes.
DEFAULT_MAX_CHARS = 500_000


class AnalyzeRequest(BaseModel):
    text: str
    mode: Literal["full", "patterns"] = "full"


def create_app(build: Callable[[], Analyzer], max_chars: int = DEFAULT_MAX_CHARS) -> FastAPI:
    """The analyzer is built at startup: if models or configuration are wrong, the service does not start."""
    if max_chars < 1:
        raise ValueError("max_chars must be at least 1")

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        app.state.analyzer = build()
        log.info("Recognizer ready, version %s", app.state.analyzer.version)
        yield

    app = FastAPI(title="PII Twin recognizer", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)

    @app.get("/health")
    def health() -> dict:
        return {"status": "ready", "version": app.state.analyzer.version}

    # A plain def runs in a worker thread, so a long analysis does not block other requests.
    @app.post("/analyze")
    def analyze(request: AnalyzeRequest) -> dict:
        # Refused before any work: the library treats it as a text it cannot protect, so it never goes out.
        if len(request.text) > max_chars:
            log.warning("Refused mode=%s chars=%d: longer than %d", request.mode, len(request.text), max_chars)
            raise HTTPException(status_code=413, detail="Text too long")
        started = time.perf_counter()
        analyzer: Analyzer = app.state.analyzer
        findings = analyzer.analyze(request.text, request.mode)
        # Never the text: only sizes and timings.
        log.info(
            "Analyzed mode=%s chars=%d findings=%d ms=%.1f",
            request.mode, len(request.text), len(findings), (time.perf_counter() - started) * 1000,
        )
        return {
            "version": analyzer.version,
            "recognizers": analyzer.recognizers(request.mode),
            "rules": analyzer.rules(),
            "findings": [finding.to_json() for finding in findings],
        }

    return app
