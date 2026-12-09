import logging

import pytest
from fastapi.testclient import TestClient

from pii_twin_recognizer.analyzer import Analyzer
from pii_twin_recognizer.app import create_app
from pii_twin_recognizer.findings import Finding


class FakeFinder:
    """Finds a fixed word and counts its calls."""

    def __init__(self, word: str, kind: str, source: str):
        self.word, self.kind, self.source, self.calls = word, kind, source, 0

    def declared(self) -> dict[str, list[str]]:
        return {self.source: [self.kind]}

    def find(self, text: str) -> list[Finding]:
        self.calls += 1
        start = text.find(self.word)
        return [] if start < 0 else [Finding(start, start + len(self.word), self.kind, 0.9, self.source)]


@pytest.fixture
def parts():
    model = FakeFinder("Emma Clarke", "PERSON", "recognizer:example/ner")
    patterns = FakeFinder("emma@example.com", "EMAIL", "recognizer:EmailRecognizer")
    return model, patterns


def client(model, patterns) -> TestClient:
    return TestClient(create_app(lambda: Analyzer([model], patterns, "abc123def456")))


def test_full_analysis_returns_findings_in_the_library_shape(parts):
    with client(*parts) as http:
        response = http.post("/analyze", json={"text": "Call Emma Clarke at emma@example.com"})
    assert response.status_code == 200
    assert response.json() == {
        "version": "abc123def456",
        "recognizers": {"recognizer:EmailRecognizer": ["EMAIL"], "recognizer:example/ner": ["PERSON"]},
        "rules": ["recognizer:EmailRecognizer"],
        "findings": [
            {"start": 5, "end": 16, "type": "PERSON", "score": 0.9, "source": "recognizer:example/ner"},
            {"start": 20, "end": 36, "type": "EMAIL", "score": 0.9, "source": "recognizer:EmailRecognizer"},
        ],
    }


def test_patterns_mode_never_calls_the_models(parts):
    model, patterns = parts
    with client(model, patterns) as http:
        model.calls = 0
        response = http.post("/analyze", json={"text": "Call Emma Clarke at emma@example.com", "mode": "patterns"})
    assert [f["type"] for f in response.json()["findings"]] == ["EMAIL"]
    assert response.json()["recognizers"] == {"recognizer:EmailRecognizer": ["EMAIL"]}
    assert model.calls == 0


def test_health_reports_the_version(parts):
    with client(*parts) as http:
        assert http.get("/health").json() == {"status": "ready", "version": "abc123def456"}


def test_wrong_requests_are_refused(parts):
    with client(*parts) as http:
        assert http.post("/analyze", json={"text": "Hi", "mode": "fast"}).status_code == 422
        assert http.post("/analyze", json={}).status_code == 422
        assert http.get("/docs").status_code == 404


def test_the_service_does_not_start_when_the_analyzer_fails():
    def broken() -> Analyzer:
        raise RuntimeError("Model example/ner is not in the model volume")

    with pytest.raises(RuntimeError, match="model volume"):
        with TestClient(create_app(broken)):
            pass


def test_logs_never_contain_the_text(parts, caplog):
    with caplog.at_level(logging.INFO, logger="pii_twin_recognizer"), client(*parts) as http:
        http.post("/analyze", json={"text": "Call Emma Clarke at emma@example.com"})
    assert "Analyzed mode=full chars=36 findings=2" in caplog.text
    assert "Emma" not in caplog.text and "emma@" not in caplog.text


def test_a_text_longer_than_the_limit_is_refused_before_any_work(parts, caplog):
    model, patterns = parts
    app = create_app(lambda: Analyzer([model], patterns, "abc123def456"), max_chars=10)
    with caplog.at_level(logging.WARNING, logger="pii_twin_recognizer"), TestClient(app) as http:
        assert http.post("/analyze", json={"text": "0123456789"}).status_code == 200
        calls = model.calls
        assert http.post("/analyze", json={"text": "Emma Clarke"}).status_code == 413
    assert model.calls == calls
    assert "Refused mode=full chars=11" in caplog.text
    assert "Emma" not in caplog.text


def test_a_limit_below_one_is_refused():
    with pytest.raises(ValueError, match="max_chars"):
        create_app(lambda: None, max_chars=0)
