import shutil

import pytest
import torch
from safetensors.torch import load_file
from transformers import AutoModelForTokenClassification, AutoTokenizer

from pii_twin_recognizer.config import JoinSpec, ModelSpec
from pii_twin_recognizer.findings import Finding
from pii_twin_recognizer.models import FILES, PICKLE_FILES, ModelMissing, NerModel, download, join_parts

COMMIT = "0123456789abcdef0123456789abcdef01234567"


def tiny(directory, labels=None, window=8, overlap=3) -> NerModel:
    spec = ModelSpec(name="example/tiny-ner", revision=COMMIT, labels=labels or {"PER": "PERSON"}, window=window, overlap=overlap)
    return NerModel.from_parts(spec, AutoModelForTokenClassification.from_pretrained(directory), AutoTokenizer.from_pretrained(directory))


def test_model_labels_become_pattern_types(tiny_model_dir):
    (found,) = tiny(tiny_model_dir).find("Call Emma Clarke")
    assert (found.start, found.end, found.type, found.source) == (5, 16, "PERSON", "recognizer:example/tiny-ner")
    assert 0 < found.score <= 1


def test_a_model_declares_each_configured_type_once(tiny_model_dir):
    model = tiny(tiny_model_dir, labels={"PER": "PERSON", "B-PER": "PERSON", "ORG": "COMPANY"})
    assert model.declared() == {"recognizer:example/tiny-ner": ["COMPANY", "PERSON"]}


def test_labels_not_in_the_configuration_are_ignored(tiny_model_dir):
    assert tiny(tiny_model_dir, labels={"ORG": "COMPANY"}).find("Call Emma Clarke") == []


def test_a_name_across_two_windows_is_found_once(tiny_model_dir):
    # 12 words in windows of 6: "emma" closes the first window and "clarke" opens the next part.
    text = " ".join(["call"] * 5 + ["emma", "clarke"] + ["call"] * 5)
    found = tiny(tiny_model_dir).find(text)
    assert [(f.start, f.end) for f in found] == [(25, 36)]
    assert text[25:36] == "emma clarke"


def test_offsets_count_unicode_characters(tiny_model_dir):
    text = "Call 😀 Emma Clarke"
    (found,) = tiny(tiny_model_dir).find(text)
    assert text[found.start:found.end] == "Emma Clarke"
    assert found.start == 7


def test_a_word_split_into_pieces_is_covered_whole(tiny_model_dir):
    # "Clarkes" is read as "clarke" + "##s": the name must not stop before the last piece.
    text = "Call Emma Clarkes"
    (found,) = tiny(tiny_model_dir).find(text)
    assert text[found.start:found.end] == "Emma Clarkes"


def test_blank_text_gives_no_findings(tiny_model_dir):
    assert tiny(tiny_model_dir).find("   ") == []


def test_a_model_missing_from_the_volume_is_reported(tmp_path, monkeypatch):
    monkeypatch.setenv("HF_HOME", str(tmp_path))
    spec = ModelSpec(name="example/not-downloaded", revision=COMMIT, labels={"PER": "PERSON"}, window=512, overlap=64)
    with pytest.raises(ModelMissing, match="run the download command"):
        NerModel.load(spec)


def test_pickle_weights_load_only_when_allowed(tiny_model_dir, tmp_path):
    # The same tiny model, saved only as a pickle file.
    directory = tmp_path / "pickle-model"
    shutil.copytree(tiny_model_dir, directory)
    torch.save(load_file(directory / "model.safetensors"), directory / "pytorch_model.bin")
    (directory / "model.safetensors").unlink()
    spec = ModelSpec(name=str(directory), revision=COMMIT, labels={"PER": "PERSON"}, window=8, overlap=3)
    with pytest.raises(ModelMissing, match="no safetensors weights"):
        NerModel.load(spec)
    allowed = NerModel.load(ModelSpec(**{**spec.__dict__, "allow_pickle": True}))
    assert [f.type for f in allowed.find("Call Emma Clarke")] == ["PERSON"]


def test_download_fetches_the_pinned_revision_and_pickle_files_only_when_allowed(monkeypatch):
    calls = []
    monkeypatch.setattr("huggingface_hub.snapshot_download", lambda **kwargs: calls.append(kwargs))
    spec = ModelSpec(name="example/ner", revision=COMMIT, labels={"PER": "PERSON"}, window=512, overlap=64)
    download(spec)
    download(ModelSpec(**{**spec.__dict__, "allow_pickle": True}))
    assert calls == [
        {"repo_id": "example/ner", "revision": COMMIT, "allow_patterns": FILES},
        {"repo_id": "example/ner", "revision": COMMIT, "allow_patterns": FILES + PICKLE_FILES},
    ]
    assert not any(pattern.endswith((".bin", ".pt", ".pkl")) for pattern in FILES)


def test_with_two_workers_a_second_text_does_not_wait_for_the_first(tiny_model_dir):
    import threading

    spec = ModelSpec(name="example/tiny-ner", revision=COMMIT, labels={"PER": "PERSON"}, window=8, overlap=3)
    model = NerModel.from_parts(
        spec, AutoModelForTokenClassification.from_pretrained(tiny_model_dir), AutoTokenizer.from_pretrained(tiny_model_dir), workers=2,
    )
    # The first text holds one pipeline until released, like a long note of the job.
    busy, free = model._pipes.get(), model._pipes.get()
    started, release = threading.Event(), threading.Event()

    def slow(text):
        started.set()
        assert release.wait(10)
        return busy(text)

    model._pipes.put(slow)
    model._pipes.put(free)
    results = {}
    long_note = threading.Thread(target=lambda: results.update(note=model.find("Call Emma Clarke")))
    long_note.start()
    assert started.wait(10)
    try:
        (question,) = model.find("Order Emma Clarke")
        assert long_note.is_alive()
    finally:
        release.set()
        long_note.join(10)
    assert (question.start, question.end) == (6, 17)
    assert [(f.start, f.end) for f in results["note"]] == [(5, 16)]


def test_many_texts_at_once_get_the_findings_of_one_at_a_time(tiny_model_dir):
    from concurrent.futures import ThreadPoolExecutor

    spec = ModelSpec(name="example/tiny-ner", revision=COMMIT, labels={"PER": "PERSON"}, window=8, overlap=3)
    model = NerModel.from_parts(
        spec, AutoModelForTokenClassification.from_pretrained(tiny_model_dir), AutoTokenizer.from_pretrained(tiny_model_dir), workers=3,
    )
    texts = [" ".join(["call"] * n + ["emma", "clarke"] + ["order"] * (20 - n)) for n in range(20)] * 5
    expected = [[(f.start, f.end) for f in model.find(text)] for text in texts]
    with ThreadPoolExecutor(max_workers=8) as pool:
        found = list(pool.map(lambda text: [(f.start, f.end) for f in model.find(text)], texts))
    assert found == expected
    assert all(len(spans) == 1 for spans in found)


def test_a_model_needs_at_least_one_worker(tiny_model_dir):
    spec = ModelSpec(name="example/tiny-ner", revision=COMMIT, labels={"PER": "PERSON"}, window=8, overlap=3)
    with pytest.raises(ValueError, match="workers"):
        NerModel.from_parts(
            spec, AutoModelForTokenClassification.from_pretrained(tiny_model_dir), AutoTokenizer.from_pretrained(tiny_model_dir), workers=0,
        )


JOIN = JoinSpec(parts=("GIVEN_NAME", "SURNAME"), type="PERSON")


def pieces(text: str, *found: tuple[str, str, float]) -> list[Finding]:
    """Findings over the first occurrence after the previous one."""
    result, position = [], 0
    for piece, kind, score in found:
        start = text.index(piece, position)
        position = start + len(piece)
        result.append(Finding(start, position, kind, score, "recognizer:example/ner"))
    return result


@pytest.mark.parametrize(
    ("text", "found", "people"),
    [
        ("Call Emma Clarke", [("Emma", "GIVEN_NAME", 0.9), ("Clarke", "SURNAME", 0.7)], [("Emma Clarke", 0.8)]),
        ("Rossi Mario", [("Rossi", "SURNAME", 0.9), ("Mario", "GIVEN_NAME", 0.9)], [("Rossi Mario", 0.9)]),
        ("Maria Luisa Rossi", [("Maria", "GIVEN_NAME", 0.9), ("Luisa", "GIVEN_NAME", 0.9), ("Rossi", "SURNAME", 0.9)], [("Maria Luisa Rossi", 0.9)]),
        ("Emma Clarke Liam Fischer", [("Emma", "GIVEN_NAME", 0.9), ("Clarke", "SURNAME", 0.9), ("Liam", "GIVEN_NAME", 0.9), ("Fischer", "SURNAME", 0.9)],
         [("Emma Clarke", 0.9), ("Liam Fischer", 0.9)]),
        ("Emma, Clarke", [("Emma", "GIVEN_NAME", 0.9), ("Clarke", "SURNAME", 0.9)], [("Emma", 0.9), ("Clarke", 0.9)]),
        ("Emma\nClarke", [("Emma", "GIVEN_NAME", 0.9), ("Clarke", "SURNAME", 0.9)], [("Emma", 0.9), ("Clarke", 0.9)]),
        ("Emma Clarke", [("Emma", "GIVEN_NAME", 0.9), ("Clarke", "SURNAME", 0.3)], [("Emma", 0.9), ("Clarke", 0.3)]),
    ],
)
def test_name_pieces_next_to_each_other_become_one_person(text, found, people):
    joined = join_parts(text, pieces(text, *found), JOIN)
    assert [(text[f.start:f.end], round(f.score, 6)) for f in joined] == people
    assert {f.type for f in joined} == {"PERSON"}


def test_other_types_pass_untouched_and_split_a_person():
    text = "Emma Bluefin Clarke"
    found = pieces(text, ("Emma", "GIVEN_NAME", 0.9), ("Bluefin", "COMPANY", 0.9), ("Clarke", "SURNAME", 0.9))
    assert [(text[f.start:f.end], f.type) for f in join_parts(text, found, JOIN)] == [
        ("Emma", "PERSON"), ("Bluefin", "COMPANY"), ("Clarke", "PERSON"),
    ]


def test_a_joining_model_declares_the_joined_type_instead_of_the_pieces(tiny_model_dir):
    spec = ModelSpec(name="example/tiny-ner", revision=COMMIT, labels={"PER": "GIVEN_NAME", "ORG": "SURNAME", "LOC": "LOCATION"},
                     window=8, overlap=3, join=JOIN)
    model = NerModel.from_parts(spec, AutoModelForTokenClassification.from_pretrained(tiny_model_dir), AutoTokenizer.from_pretrained(tiny_model_dir))
    assert model.declared() == {"recognizer:example/tiny-ner": ["LOCATION", "PERSON"]}
