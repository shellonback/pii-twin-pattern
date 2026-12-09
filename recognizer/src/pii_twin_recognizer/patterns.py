"""Presidio pattern recognizers chosen in the configuration."""

import inspect
import re

import spacy
from presidio_analyzer import AnalyzerEngine, EntityRecognizer, Pattern, PatternRecognizer, RecognizerRegistry, predefined_recognizers
from presidio_analyzer.nlp_engine import NlpArtifacts, NlpEngine
from presidio_analyzer.predefined_recognizers import PhoneRecognizer

from .config import Config, ConfigError, PatternSpec
from .findings import Finding

# Only local rules: model-based or remote recognizers would bypass the configured models or call outside services.
ALLOWED = (PatternRecognizer, PhoneRecognizer)


class WordSplitter(NlpEngine):
    """Splits the text into words for the patterns' context, without loading a language model."""

    def __init__(self, language: str):
        try:
            self._nlp = spacy.blank(language)
        except Exception as error:
            raise ConfigError(f"Unsupported language: {language!r}") from error
        self._language = language

    def load(self) -> None:
        pass

    def is_loaded(self) -> bool:
        return True

    def process_text(self, text: str, language: str) -> NlpArtifacts:
        doc = self._nlp(text)
        # Lower-case words stand in for lemmas: enough to match context words like "phone".
        return NlpArtifacts(
            entities=[], tokens=doc, tokens_indices=[token.idx for token in doc],
            lemmas=[token.lower_ for token in doc], nlp_engine=self, language=language,
        )

    def process_batch(self, texts, language, batch_size=1, n_process=1, **kwargs):
        for text in texts:
            yield text, self.process_text(text, language)

    def is_stopword(self, word: str, language: str) -> bool:
        return False

    def is_punct(self, word: str, language: str) -> bool:
        return False

    def get_supported_entities(self) -> list[str]:
        return []

    def get_supported_languages(self) -> list[str]:
        return [self._language]


class PatternFinder:
    """Runs the enabled patterns and gives each result the type set in the configuration."""

    def __init__(self, config: Config):
        self._language = config.language
        self._types: dict[str, str] = {}
        # A Presidio class can score low what it has in fact checked (a valid phone number with no "call" nearby).
        self._least: dict[str, float] = {}
        presidio = [spec for spec in config.patterns if spec.honorifics is None]
        self._titled = [TitledName(spec) for spec in config.patterns if spec.honorifics is not None]
        recognizers = [self._build(spec, config.language) for spec in presidio]
        for spec, recognizer in zip(presidio, recognizers):
            self._types[recognizer.name] = spec.type
            if spec.regex is None and spec.score is not None:
                self._least[recognizer.name] = spec.score
        self._engine = None
        if recognizers:
            registry = RecognizerRegistry(recognizers=recognizers, supported_languages=[config.language])
            self._engine = AnalyzerEngine(
                registry=registry, nlp_engine=WordSplitter(config.language), supported_languages=[config.language],
            )

    def declared(self) -> dict[str, list[str]]:
        """Types each pattern can give, by source."""
        declared = {f"recognizer:{name}": [kind] for name, kind in self._types.items()}
        declared.update({f"recognizer:{titled.spec.name}": [titled.spec.type] for titled in self._titled})
        return declared

    def find(self, text: str) -> list[Finding]:
        if not text:
            return []
        findings = [finding for titled in self._titled for finding in titled.find(text)]
        for result in self._engine.analyze(text, self._language) if self._engine else []:
            name = result.recognition_metadata.get("recognizer_name", "")
            kind = self._types.get(name)
            if kind is not None:
                findings.append(Finding(result.start, result.end, kind, max(float(result.score), self._least.get(name, 0.0)), f"recognizer:{name}"))
        return findings

    @staticmethod
    def _build(spec: PatternSpec, language: str) -> EntityRecognizer:
        name, options = spec.name, spec.options
        if spec.regex is not None:
            # The project's own pattern, for shapes the standard ones miss (an email on an internal domain).
            return PatternRecognizer(
                supported_entity=spec.type, name=name, supported_language=language,
                patterns=[Pattern(name=name, regex=spec.regex, score=spec.score)],
            )
        cls = getattr(predefined_recognizers, name, None)
        if not inspect.isclass(cls) or not issubclass(cls, ALLOWED):
            raise ConfigError(f"Unknown pattern recognizer: {name!r}")
        arguments = dict(options)
        if "supported_language" in inspect.signature(cls.__init__).parameters:
            arguments["supported_language"] = language
        try:
            return cls(**arguments)
        except (TypeError, ValueError) as error:
            raise ConfigError(f"Invalid options for {name}: {error}") from error


class TitledName:
    """The capitalised words after a title ("Dr. Fischer", "Mrs Emma Clarke"): a name even when alone."""

    # Up to three words after the title; only the capitalised ones at the start are kept.
    _WORDS = re.compile(r"[^\W\d_][\w'’-]*(?:[ \t\u00a0]+[^\W\d_][\w'’-]*){0,2}")

    def __init__(self, spec: PatternSpec):
        self.spec = spec
        titles = "|".join(re.escape(title.rstrip(".")) for title in sorted(spec.honorifics or (), key=len, reverse=True))
        # With a dot any case is a title ("sig.", "Dr."); without one only as written, or "I miss Paris" would match.
        self._title = re.compile(rf"(?<!\w)(?:(?i:{titles})\.|(?:{titles})(?=\s))[ \t\u00a0]+")

    def find(self, text: str) -> list[Finding]:
        findings = []
        for title in self._title.finditer(text):
            words = self._WORDS.match(text, title.end())
            if words is None:
                continue
            kept = []
            for word in re.finditer(r"\S+", words.group()):
                if not word.group()[0].isupper():
                    break
                kept.append(word)
            if kept:
                start, end = words.start() + kept[0].start(), words.start() + kept[-1].end()
                findings.append(Finding(start, end, self.spec.type, self.spec.score or 0.9, f"recognizer:{self.spec.name}"))
        return findings
