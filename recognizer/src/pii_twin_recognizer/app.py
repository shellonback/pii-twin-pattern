"""HTTP API of the recognizer: analyze and health."""

import logging
import time
from collections.abc import Callable
from contextlib import asynccontextmanager
from typing import Literal

from fastapi import FastAPI
from pydantic import BaseModel

from .analyzer import Analyzer

log = logging.getLogger("pii_twin_recognizer")


class AnalyzeRequest(BaseModel):
    text: str
    mode: Literal["full", "patterns"] = "full"


def create_app(build: Callable[[], Analyzer]) -> FastAPI:
    """The analyzer is built at startup: if models or configuration are wrong, the service does not start."""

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
            "findings": [finding.to_json() for finding in findings],
        }

    return app
