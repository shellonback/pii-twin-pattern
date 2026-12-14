import pytest

from pii_twin_recognizer.findings import trim_edges


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        (" Emma Clarke", "Emma Clarke"),
        ("# Emma Clarke,", "Emma Clarke"),
        ("(Emma Clarke).", "Emma Clarke"),
        ("Emma Clarke.", "Emma Clarke"),
        ("Bluefin Logistics Ltd.", "Bluefin Logistics Ltd."),
        ("Bluefin S.p.A.", "Bluefin S.p.A."),
        ("Emma Clarke", "Emma Clarke"),
    ],
)
def test_edges_lose_spaces_and_punctuation(text, expected):
    start, end = trim_edges(text, 0, len(text))
    assert text[start:end] == expected


def test_only_punctuation_trims_to_nothing():
    start, end = trim_edges(" , ", 0, 3)
    assert start == end


def test_offsets_stay_inside_the_given_stretch():
    text = "Call with Emma Clarke today"
    assert trim_edges(text, 9, 21) == (10, 21)
