"""Reads and checks the recognizer configuration (models.yaml)."""

import hashlib
import json
import re
from dataclasses import asdict, dataclass, field
from importlib.metadata import version as package_version
from pathlib import Path
from typing import Any

import yaml

from . import __version__

# Types become codes like [[PERSON_14]], so they keep that shape.
TYPE_PATTERN = re.compile(r"^[A-Z][A-Z0-9_]*$")
COMMIT_PATTERN = re.compile(r"^[0-9a-f]{40}$")


class ConfigError(ValueError):
    """The configuration cannot be used: the service does not start."""


@dataclass(frozen=True)
class JoinSpec:
    # Pieces of a name the model finds apart ("Emma" + "Clarke"), joined into one value of the type.
    parts: tuple[str, ...]
    type: str
    # Pieces less sure than this stay apart.
    min_score: float = 0.5


@dataclass(frozen=True)
class ModelSpec:
    name: str
    revision: str
    labels: dict[str, str]
    window: int
    overlap: int
    # Pickle weights can run code when loaded: only for trusted models without safetensors.
    allow_pickle: bool = False
    join: JoinSpec | None = None


@dataclass(frozen=True)
class PatternSpec:
    name: str
    type: str
    options: dict[str, Any] = field(default_factory=dict)
    # The project's own pattern: a regular expression instead of a Presidio class, with the confidence of its findings.
    regex: str | None = None
    # For a Presidio class: the least confidence of what it finds (None leaves its own scores).
    score: float | None = None
    # Titles ("Dr", "Mrs") that make the capitalised words after them a value of the type.
    honorifics: tuple[str, ...] | None = None


@dataclass(frozen=True)
class Config:
    language: str
    models: tuple[ModelSpec, ...]
    patterns: tuple[PatternSpec, ...]


def load_config(path: str | Path) -> Config:
    """Reads the YAML file and checks it."""
    try:
        data = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError as error:
        raise ConfigError(f"Configuration file not found: {path}") from error
    except yaml.YAMLError as error:
        raise ConfigError(f"Configuration file is not valid YAML: {error}") from error
    return parse_config(data)


def parse_config(data: Any) -> Config:
    """Checks the configuration: unknown keys are refused, so a typo never goes unnoticed."""
    root = _mapping(data, "configuration", required={"language"}, optional={"models", "patterns"})
    language = _text(root["language"], "language")
    models = tuple(_model(item, index) for index, item in enumerate(_list(root.get("models", []), "models")))
    patterns = tuple(_pattern(item, index) for index, item in enumerate(_list(root.get("patterns", []), "patterns")))
    if not models and not patterns:
        raise ConfigError("The configuration needs at least one model or pattern")
    _unique([model.name for model in models], "model")
    _unique([pattern.name for pattern in patterns], "pattern")
    return Config(language=language, models=models, patterns=patterns)


def config_version(config: Config) -> str:
    """Fingerprint of everything that shapes the findings: when it changes, pairs are regenerated."""
    canonical = json.dumps(
        {
            "config": asdict(config),
            "presidio": package_version("presidio-analyzer"),
            "transformers": package_version("transformers"),
            "service": __version__,
        },
        sort_keys=True,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:12]


def _model(data: Any, index: int) -> ModelSpec:
    where = f"models[{index}]"
    item = _mapping(data, where, required={"name", "revision", "labels", "window", "overlap"}, optional={"allow_pickle", "join"})
    revision = _text(item["revision"], f"{where}.revision")
    if not COMMIT_PATTERN.match(revision):
        raise ConfigError(f"{where}.revision must be a full 40-character commit hash, got {revision!r}")
    labels = _mapping(item["labels"], f"{where}.labels")
    if not labels:
        raise ConfigError(f"{where}.labels needs at least one label")
    window = _integer(item["window"], f"{where}.window", minimum=8)
    overlap = _integer(item["overlap"], f"{where}.overlap", minimum=0)
    if overlap >= window // 2:
        raise ConfigError(f"{where}.overlap must be less than half the window")
    types = {_text(label, f"{where}.labels"): _type(kind, f"{where}.labels.{label}") for label, kind in labels.items()}
    return ModelSpec(
        name=_text(item["name"], f"{where}.name"),
        revision=revision,
        labels=types,
        window=window,
        overlap=overlap,
        allow_pickle=_flag(item.get("allow_pickle", False), f"{where}.allow_pickle"),
        join=None if "join" not in item else _join(item["join"], f"{where}.join", set(types.values())),
    )


def _join(data: Any, where: str, labelled: set[str]) -> JoinSpec:
    item = _mapping(data, where, required={"parts", "type"}, optional={"min_score"})
    parts = tuple(_type(part, f"{where}.parts") for part in _list(item["parts"], f"{where}.parts"))
    if len(set(parts)) < 2:
        raise ConfigError(f"{where}.parts needs at least two different types")
    missing = set(parts) - labelled
    if missing:
        raise ConfigError(f"{where}.parts are not types of the model's labels: {', '.join(sorted(missing))}")
    kind = _type(item["type"], f"{where}.type")
    if kind in parts:
        raise ConfigError(f"{where}.type must differ from its parts")
    return JoinSpec(parts=parts, type=kind, min_score=_score(item.get("min_score", 0.5), f"{where}.min_score"))


def _pattern(data: Any, index: int) -> PatternSpec:
    where = f"patterns[{index}]"
    item = _mapping(data, where, required={"name", "type"}, optional={"options", "regex", "score", "honorifics"})
    honorifics = None
    if "honorifics" in item:
        if "options" in item or "regex" in item:
            raise ConfigError(f"{where} has honorifics: it takes no options or regex")
        honorifics = tuple(_text(title, f"{where}.honorifics") for title in _list(item["honorifics"], f"{where}.honorifics"))
        if not honorifics:
            raise ConfigError(f"{where}.honorifics needs at least one title")
    regex = None
    if "regex" in item:
        if "options" in item:
            raise ConfigError(f"{where} has a regex of its own: options are only for Presidio recognizers")
        regex = _text(item["regex"], f"{where}.regex")
        try:
            re.compile(regex)
        except re.error as error:
            raise ConfigError(f"{where}.regex is not a valid regular expression: {error}") from error
    own = regex is not None or honorifics is not None
    score = item.get("score", (0.9 if honorifics else 0.85) if own else None)
    if score is not None:
        score = _score(score, f"{where}.score")
    return PatternSpec(
        name=_text(item["name"], f"{where}.name"),
        type=_type(item["type"], f"{where}.type"),
        options=dict(_mapping(item.get("options", {}), f"{where}.options")),
        regex=regex,
        score=score,
        honorifics=honorifics,
    )


def _mapping(value: Any, where: str, required: set[str] | None = None, optional: set[str] | None = None) -> dict:
    if not isinstance(value, dict):
        raise ConfigError(f"{where} must be a mapping")
    if required is not None:
        missing = required - value.keys()
        unknown = value.keys() - required - (optional or set())
        if missing:
            raise ConfigError(f"{where} is missing {', '.join(sorted(missing))}")
        if unknown:
            raise ConfigError(f"{where} has unknown keys: {', '.join(sorted(map(str, unknown)))}")
    return value


def _list(value: Any, where: str) -> list:
    if not isinstance(value, list):
        raise ConfigError(f"{where} must be a list")
    return value


def _text(value: Any, where: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ConfigError(f"{where} must be a non-empty string")
    return value.strip()


def _type(value: Any, where: str) -> str:
    text = _text(value, where)
    if not TYPE_PATTERN.match(text):
        raise ConfigError(f"{where} must be an upper-case type like PERSON, got {text!r}")
    return text


def _integer(value: Any, where: str, minimum: int) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or value < minimum:
        raise ConfigError(f"{where} must be an integer >= {minimum}")
    return value


def _score(value: Any, where: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 < value <= 1:
        raise ConfigError(f"{where} must be a number above 0 and up to 1")
    return float(value)


def _flag(value: Any, where: str) -> bool:
    if not isinstance(value, bool):
        raise ConfigError(f"{where} must be true or false")
    return value


def _unique(names: list[str], kind: str) -> None:
    seen = {name for name in names if names.count(name) > 1}
    if seen:
        raise ConfigError(f"Duplicate {kind}: {', '.join(sorted(seen))}")
