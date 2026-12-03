import pytest

from pii_twin_recognizer.config import ConfigError, parse_config
from pii_twin_recognizer.patterns import PatternFinder


def finder(*patterns: dict, language: str = "en") -> PatternFinder:
    return PatternFinder(parse_config({"language": language, "patterns": list(patterns)}))


def test_patterns_find_data_and_take_the_configured_type():
    found = finder({"name": "EmailRecognizer", "type": "EMAIL"}, {"name": "IbanRecognizer", "type": "IBAN"}).find(
        "Write to emma.clarke@example.com, IBAN GB82 WEST 1234 5698 7654 32."
    )
    assert [(f.type, f.start, f.end, f.source) for f in found] == [
        ("EMAIL", 9, 32, "recognizer:EmailRecognizer"),
        ("IBAN", 39, 66, "recognizer:IbanRecognizer"),
    ]
    assert all(f.score == 1.0 for f in found)


def test_each_pattern_declares_its_type():
    declared = finder({"name": "EmailRecognizer", "type": "EMAIL"}, {"name": "IbanRecognizer", "type": "IBAN"}).declared()
    assert declared == {"recognizer:EmailRecognizer": ["EMAIL"], "recognizer:IbanRecognizer": ["IBAN"]}


def test_offsets_count_unicode_characters():
    text = "😀 Write to emma.clarke@example.com"
    (found,) = finder({"name": "EmailRecognizer", "type": "EMAIL"}).find(text)
    assert (found.start, found.end) == (11, 34)
    assert text[found.start:found.end] == "emma.clarke@example.com"


def test_options_reach_the_recognizer():
    phone = {"name": "PhoneRecognizer", "type": "PHONE", "options": {"supported_regions": ["GB"]}}
    (found,) = finder(phone).find("Call +44 20 7946 0958 today")
    assert (found.type, found.start, found.end) == ("PHONE", 5, 21)
    with pytest.raises(ConfigError, match="Invalid options"):
        finder({"name": "EmailRecognizer", "type": "EMAIL", "options": {"colour": "blue"}})


@pytest.mark.parametrize("name", ["AzureAILanguageRecognizer", "SpacyRecognizer", "TransformersRecognizer", "NoSuchRecognizer", "AnalyzerEngine"])
def test_only_local_pattern_recognizers_are_accepted(name):
    with pytest.raises(ConfigError, match="Unknown pattern recognizer"):
        finder({"name": name, "type": "PERSON"})


def test_an_unknown_language_is_refused():
    with pytest.raises(ConfigError, match="Unsupported language"):
        finder({"name": "EmailRecognizer", "type": "EMAIL"}, language="xx-nowhere")


def test_empty_text_gives_no_findings():
    assert finder({"name": "EmailRecognizer", "type": "EMAIL"}).find("") == []
