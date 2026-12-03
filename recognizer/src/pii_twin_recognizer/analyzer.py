"""Puts models and patterns together behind one call."""

import threading
from typing import Literal, Protocol

from .config import Config, config_version
from .findings import Finding
from .models import NerModel
from .patterns import PatternFinder

Mode = Literal["full", "patterns"]


class Finder(Protocol):
    def declared(self) -> dict[str, list[str]]: ...

    def find(self, text: str) -> list[Finding]: ...


class Analyzer:
    """Full analysis for the pairs; patterns only for the Gate's final check."""

    def __init__(self, models: list[Finder], patterns: Finder, version: str):
        self._models = models
        self._patterns = patterns
        self.version = version
        # Model pipelines are not thread-safe; patterns stay outside the lock so the final check never waits.
        self._lock = threading.Lock()

    @classmethod
    def from_config(cls, config: Config) -> "Analyzer":
        models = [NerModel.load(spec) for spec in config.models]
        analyzer = cls(models, PatternFinder(config), config_version(config))
        # Loads lazy parts (like the email domain list) now, not on the first real request.
        analyzer.analyze("Warm-up text for warm.up@example.com.", "full")
        return analyzer

    def recognizers(self, mode: Mode) -> dict[str, list[str]]:
        """Sources used in the mode with the types they can give: the library needs them to tell agreement."""
        declared = dict(self._patterns.declared())
        if mode == "full":
            for model in self._models:
                declared.update(model.declared())
        return declared

    def analyze(self, text: str, mode: Mode) -> list[Finding]:
        findings = self._patterns.find(text)
        if mode == "full":
            with self._lock:
                for model in self._models:
                    findings.extend(model.find(text))
        return sorted(findings, key=lambda finding: (finding.start, finding.end, finding.source))
