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


def test_the_project_can_add_its_own_patterns_for_internal_domains():
    config = parse_config({
        "language": "en",
        "patterns": [
            {"name": "EmailRecognizer", "type": "EMAIL"},
            {"name": "AnyEmail", "type": "EMAIL", "regex": r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*", "score": 0.9},
            {"name": "AnyLink", "type": "URL", "regex": r"(?:https?://|www\.)[^\s<>\"]*[^\s<>\".,;:!?)]"},
        ],
    })
    finder = PatternFinder(config)
    assert finder.declared() == {
        "recognizer:EmailRecognizer": ["EMAIL"], "recognizer:AnyEmail": ["EMAIL"], "recognizer:AnyLink": ["URL"],
    }
    text = "Write to anna@corp.local, bob@intranet or liam@bluefin.example. See https://crm.corp.local/customers."
    found = {(text[f.start:f.end], f.type, f.source, f.score) for f in finder.find(text)}
    assert found == {
        ("anna@corp.local", "EMAIL", "recognizer:AnyEmail", 0.9),
        ("bob@intranet", "EMAIL", "recognizer:AnyEmail", 0.9),
        ("liam@bluefin.example", "EMAIL", "recognizer:AnyEmail", 0.9),
        ("https://crm.corp.local/customers", "URL", "recognizer:AnyLink", 0.85),
    }


def test_the_example_configuration_covers_emails_and_links_on_any_domain():
    from pathlib import Path

    from pii_twin_recognizer.config import load_config

    finder = PatternFinder(load_config(Path(__file__).parent.parent / "models.example.yaml"))
    text = "Write to sofia@northwind.example or see www.northwind.example/offers, then emma@example.com."
    covered = sorted({(f.start, f.end, f.type) for f in finder.find(text)})
    for piece, kind in [("sofia@northwind.example", "EMAIL"), ("www.northwind.example/offers", "URL"), ("emma@example.com", "EMAIL")]:
        start = text.index(piece)
        assert (start, start + len(piece), kind) in covered, piece


def test_a_score_on_a_presidio_pattern_is_the_least_confidence_of_its_findings():
    # No word like "call" or "phone" next to the number: Presidio alone gives 0.4.
    text = "Sofia Lindqvist of Bluefin Logistics is on +44 20 7946 0958 this week"
    phone = {"name": "PhoneRecognizer", "type": "PHONE", "options": {"supported_regions": ["GB"]}}
    (plain,) = finder(phone).find(text)
    (raised,) = finder({**phone, "score": 0.75}).find(text)
    assert plain.score == pytest.approx(0.4)
    assert raised.score == pytest.approx(0.75)
    assert text[raised.start:raised.end] == "+44 20 7946 0958"
    # A higher score of the class is kept.
    email = {"name": "EmailRecognizer", "type": "EMAIL", "score": 0.6}
    assert finder(email).find("Write to emma.clarke@example.com")[0].score == 1.0


TITLED = {"name": "TitledName", "type": "PERSON", "honorifics": ["Mr", "Mrs", "Miss", "Dr", "dott.ssa", "avv"]}


@pytest.mark.parametrize(
    ("text", "names"),
    [
        ("Ask Dr. Fischer about it", ["Fischer"]),
        ("Mrs Emma Clarke called", ["Emma Clarke"]),
        ("la dott.ssa Ferraris e l'avv. Moretti", ["Ferraris", "Moretti"]),
        ("DR. FISCHER", ["FISCHER"]),
        ("I miss Paris", []),
        ("Ask Dr. about it", []),
        ("Mr\nFischer", []),
    ],
)
def test_the_capitalised_words_after_a_title_are_a_name(text, names):
    found = finder(TITLED).find(text)
    assert [text[f.start:f.end] for f in found] == names
    assert all((f.type, f.score, f.source) == ("PERSON", 0.9, "recognizer:TitledName") for f in found)


def test_titled_names_work_next_to_presidio_patterns():
    found = finder(TITLED, {"name": "EmailRecognizer", "type": "EMAIL"}).find("Mr Fischer, fischer@example.com")
    assert sorted(f.type for f in found) == ["EMAIL", "PERSON"]
    assert finder(TITLED).declared() == {"recognizer:TitledName": ["PERSON"]}
