import shutil

import pytest
import torch
from safetensors.torch import load_file
from transformers import AutoModelForTokenClassification, AutoTokenizer

from pii_twin_recognizer.config import ModelSpec
from pii_twin_recognizer.models import FILES, PICKLE_FILES, ModelMissing, NerModel, download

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
