import copy
from pathlib import Path

import pytest

from pii_twin_recognizer.config import ConfigError, config_version, load_config, parse_config

COMMIT = "0123456789abcdef0123456789abcdef01234567"
VALID = {
    "language": "en",
    "models": [{"name": "example/ner", "revision": COMMIT, "labels": {"PER": "PERSON"}, "window": 512, "overlap": 64}],
    "patterns": [{"name": "EmailRecognizer", "type": "EMAIL"}],
}


def changed(path: str, value) -> dict:
    """A copy of the valid configuration with one value replaced."""
    data = copy.deepcopy(VALID)
    target = data
    keys = path.split(".")
    for key in keys[:-1]:
        target = target[int(key)] if key.isdigit() else target[key]
    last = keys[-1]
    if value is None:
        del target[last]
    else:
        target[last] = value
    return data


def test_a_valid_configuration_is_read():
    config = parse_config(VALID)
    assert config.language == "en"
    assert config.models[0].labels == {"PER": "PERSON"}
    assert config.patterns[0].options == {}


def test_the_example_file_is_a_valid_configuration():
    config = load_config(Path(__file__).parent.parent / "models.example.yaml")
    assert len(config.models) == 1
    assert set(config.models[0].labels.values()) == {"PERSON", "COMPANY", "LOCATION"}
    assert config.patterns


@pytest.mark.parametrize(
    ("path", "value", "message"),
    [
        ("models.0.revision", "main", "commit hash"),
        ("models.0.labels", {}, "at least one label"),
        ("models.0.labels", {"PER": "person"}, "upper-case"),
        ("models.0.window", 4, "window"),
        ("models.0.overlap", 256, "half the window"),
        ("models.0.lables", {"PER": "PERSON"}, "unknown keys"),
        ("models.0.allow_pickle", "yes", "true or false"),
        ("patterns.0.type", "e-mail", "upper-case"),
        ("language", None, "missing language"),
        ("models", "example/ner", "must be a list"),
        ("models.0.join", {"parts": ["GIVEN_NAME"], "type": "PERSON"}, "two different types"),
        ("models.0.join", {"parts": ["GIVEN_NAME", "SURNAME"], "type": "PERSON"}, "not types of the model's labels"),
        ("models.0.join", {"parts": ["PERSON", "PERSON"], "type": "PERSON"}, "two different types"),
        ("patterns.0.honorifics", [], "at least one title"),
    ],
)
def test_wrong_values_are_refused_with_a_clear_reason(path, value, message):
    with pytest.raises(ConfigError, match=message):
        parse_config(changed(path, value))


def test_pickle_weights_are_refused_unless_allowed():
    assert parse_config(VALID).models[0].allow_pickle is False
    assert parse_config(changed("models.0.allow_pickle", True)).models[0].allow_pickle is True


def test_a_configuration_needs_a_model_or_a_pattern():
    with pytest.raises(ConfigError, match="at least one model or pattern"):
        parse_config({"language": "en"})


def test_duplicate_names_are_refused():
    data = copy.deepcopy(VALID)
    data["patterns"].append({"name": "EmailRecognizer", "type": "MAIL"})
    with pytest.raises(ConfigError, match="Duplicate pattern"):
        parse_config(data)


def test_a_missing_file_is_reported():
    with pytest.raises(ConfigError, match="not found"):
        load_config("/nowhere/models.yaml")


def test_the_version_changes_only_when_the_findings_can_change():
    base = config_version(parse_config(VALID))
    assert config_version(parse_config(copy.deepcopy(VALID))) == base
    assert config_version(parse_config(changed("models.0.revision", "f" * 40))) != base
    assert config_version(parse_config(changed("patterns.0.type", "MAIL"))) != base
    assert config_version(parse_config(changed("language", "de"))) != base
    assert len(base) == 12


def test_a_pattern_of_the_project_needs_a_valid_regex_and_score():
    def patterns(item):
        return parse_config({"language": "en", "patterns": [item]}).patterns

    (own,) = patterns({"name": "AnyEmail", "type": "EMAIL", "regex": r"\S+@\S+"})
    assert (own.regex, own.score) == (r"\S+@\S+", 0.85)
    assert patterns({"name": "EmailRecognizer", "type": "EMAIL"})[0].regex is None
    for item, message in [
        ({"name": "Bad", "type": "EMAIL", "regex": "("}, "not a valid regular expression"),
        ({"name": "Bad", "type": "EMAIL", "regex": "x", "score": 1.5}, "score must be"),
        ({"name": "Bad", "type": "EMAIL", "regex": "x", "score": True}, "score must be"),
        ({"name": "Bad", "type": "EMAIL", "regex": "x", "options": {}}, "options are only"),
        ({"name": "PhoneRecognizer", "type": "PHONE", "score": 0}, "score must be"),
    ]:
        with pytest.raises(ConfigError, match=message):
            patterns(item)


def test_a_presidio_pattern_keeps_its_scores_unless_one_is_set():
    plain, raised = parse_config({"language": "en", "patterns": [
        {"name": "EmailRecognizer", "type": "EMAIL"},
        {"name": "PhoneRecognizer", "type": "PHONE", "score": 0.75},
    ]}).patterns
    assert (plain.score, raised.score) == (None, 0.75)


def test_a_model_can_join_name_pieces():
    data = changed("models.0.labels", {"B-GIVEN": "GIVEN_NAME", "B-SUR": "SURNAME", "ORG": "COMPANY"})
    data["models"][0]["join"] = {"parts": ["GIVEN_NAME", "SURNAME"], "type": "PERSON"}
    join = parse_config(data).models[0].join
    assert (join.parts, join.type, join.min_score) == (("GIVEN_NAME", "SURNAME"), "PERSON", 0.5)


def test_a_titled_name_pattern_takes_no_regex_or_options_and_scores_0_9_by_default():
    titled = {"name": "TitledName", "type": "PERSON", "honorifics": ["Dr", "Mrs."]}
    assert parse_config({"language": "en", "patterns": [titled]}).patterns[0].score == 0.9
    for extra in ({"regex": "x"}, {"options": {}}):
        with pytest.raises(ConfigError, match="takes no options or regex"):
            parse_config({"language": "en", "patterns": [{**titled, **extra}]})
