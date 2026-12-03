"""NER models chosen in the configuration: download once, then load only from the model volume."""

import logging
from typing import Any

from .config import ModelSpec
from .findings import Finding

log = logging.getLogger("pii_twin_recognizer")

# Weights as safetensors: older pickle files can run code when loaded.
FILES = ["*.json", "*.safetensors", "*.txt", "*.model", "*.tiktoken"]
PICKLE_FILES = ["pytorch_model*.bin"]


class ModelMissing(RuntimeError):
    """The pinned revision is not in the model volume."""


class NerModel:
    """One token-classification model, read in overlapping windows."""

    def __init__(self, spec: ModelSpec, pipe: Any):
        self.spec = spec
        self._pipe = pipe

    @classmethod
    def load(cls, spec: ModelSpec) -> "NerModel":
        """Loads the pinned revision from the volume, never from the internet."""
        from transformers import AutoModelForTokenClassification, AutoTokenizer

        if spec.allow_pickle:
            log.warning("Model %s may load pickle weights: allowed by allow_pickle", spec.name)
        try:
            tokenizer = AutoTokenizer.from_pretrained(
                spec.name, revision=spec.revision, local_files_only=True, model_max_length=spec.window,
            )
            # None lets transformers fall back to pickle weights when there are no safetensors.
            model = AutoModelForTokenClassification.from_pretrained(
                spec.name, revision=spec.revision, local_files_only=True, use_safetensors=None if spec.allow_pickle else True,
            )
        except OSError as error:
            if not spec.allow_pickle and "model.safetensors" in str(error):
                raise ModelMissing(
                    f"Model {spec.name} has no safetensors weights: convert it, or set allow_pickle: true if you trust it"
                ) from error
            raise ModelMissing(
                f"Model {spec.name} at revision {spec.revision[:12]} is not in the model volume: run the download command"
            ) from error
        return cls.from_parts(spec, model, tokenizer)

    @classmethod
    def from_parts(cls, spec: ModelSpec, model: Any, tokenizer: Any) -> "NerModel":
        from transformers import pipeline

        tokenizer.model_max_length = spec.window
        # One label per whole word, the most confident of its pieces: "Bluefin" is never split into "Blue" + "fin".
        pipe = pipeline(
            "token-classification", model=model.eval(), tokenizer=tokenizer,
            aggregation_strategy="max", stride=spec.overlap, device="cpu",
        )
        return cls(spec, pipe)

    def declared(self) -> dict[str, list[str]]:
        """Types this model can give, by source."""
        return {f"recognizer:{self.spec.name}": sorted(set(self.spec.labels.values()))}

    def find(self, text: str) -> list[Finding]:
        if not text.strip():
            return []
        findings = []
        for entity in self._pipe(text):
            kind = self.spec.labels.get(entity["entity_group"])
            if kind is not None:
                findings.append(
                    Finding(int(entity["start"]), int(entity["end"]), kind, float(entity["score"]), f"recognizer:{self.spec.name}")
                )
        return findings


def download(spec: ModelSpec) -> None:
    """Fetches the pinned revision into the model volume; the only step that goes online."""
    from huggingface_hub import snapshot_download

    log.info("Downloading %s at revision %s", spec.name, spec.revision[:12])
    files = FILES + PICKLE_FILES if spec.allow_pickle else FILES
    snapshot_download(repo_id=spec.name, revision=spec.revision, allow_patterns=files)
