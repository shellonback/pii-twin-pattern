"""NER models chosen in the configuration: download once, then load only from the model volume."""

import copy
import logging
import queue
from dataclasses import replace
from typing import Any

from .config import JoinSpec, ModelSpec
from .findings import Finding, trim_edges

log = logging.getLogger("pii_twin_recognizer")

# Weights as safetensors: older pickle files can run code when loaded.
FILES = ["*.json", "*.safetensors", "*.txt", "*.model", "*.tiktoken"]
PICKLE_FILES = ["pytorch_model*.bin"]


class ModelMissing(RuntimeError):
    """The pinned revision is not in the model volume."""


class NerModel:
    """One token-classification model, read in overlapping windows."""

    def __init__(self, spec: ModelSpec, pipes: list[Any]):
        self.spec = spec
        # A pipeline serves one text at a time; with several, a long note does not make a question wait.
        self._pipes: queue.Queue = queue.Queue()
        for pipe in pipes:
            self._pipes.put(pipe)

    @classmethod
    def load(cls, spec: ModelSpec, workers: int = 1) -> "NerModel":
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
        return cls.from_parts(spec, model, tokenizer, workers)

    @classmethod
    def from_parts(cls, spec: ModelSpec, model: Any, tokenizer: Any, workers: int = 1) -> "NerModel":
        from transformers import pipeline

        if workers < 1:
            raise ValueError("workers must be at least 1")
        tokenizer.model_max_length = spec.window
        model = model.eval()
        # The weights are only read, so every pipeline shares them: more workers cost no more memory.
        # A tokenizer keeps state while it works, so each pipeline has its own copy.
        # One label per whole word, the most confident of its pieces: "Bluefin" is never split into "Blue" + "fin".
        pipes = [
            pipeline(
                "token-classification", model=model, tokenizer=tokenizer if index == 0 else copy.deepcopy(tokenizer),
                aggregation_strategy="max", stride=spec.overlap, device="cpu",
            )
            for index in range(workers)
        ]
        return cls(spec, pipes)

    def declared(self) -> dict[str, list[str]]:
        """Types this model can give, by source."""
        types = set(self.spec.labels.values())
        join = self.spec.join
        if join is not None:
            types = types - set(join.parts) | {join.type}
        return {f"recognizer:{self.spec.name}": sorted(types)}

    def find(self, text: str) -> list[Finding]:
        if not text.strip():
            return []
        pipe = self._pipes.get()
        try:
            entities = pipe(text)
        finally:
            self._pipes.put(pipe)
        findings = []
        for entity in entities:
            kind = self.spec.labels.get(entity["entity_group"])
            if kind is None:
                continue
            # Byte-level tokenizers put the space before a word in its first piece: offsets start at the word.
            start, end = trim_edges(text, int(entity["start"]), int(entity["end"]))
            if start < end:
                findings.append(Finding(start, end, kind, float(entity["score"]), f"recognizer:{self.spec.name}"))
        return findings if self.spec.join is None else join_parts(text, findings, self.spec.join)


def join_parts(text: str, findings: list[Finding], join: JoinSpec) -> list[Finding]:
    """Joins name pieces next to each other into one value; "Emma Clarke Liam Fischer" stays two people."""
    parts = set(join.parts)
    joined: list[Finding] = []
    group: list[Finding] = []

    def close() -> None:
        if group:
            score = sum(piece.score for piece in group) / len(group)
            joined.append(Finding(group[0].start, group[-1].end, join.type, score, group[0].source))
            group.clear()

    for finding in sorted(findings, key=lambda f: (f.start, f.end)):
        if finding.type not in parts:
            close()
            joined.append(finding)
            continue
        if finding.score < join.min_score:
            close()
            joined.append(replace(finding, type=join.type))
            continue
        if group:
            gap = text[group[-1].end:finding.start]
            # Only spaces between pieces: a comma or a line break separates two values.
            apart = finding.start < group[-1].end or any(char not in " \t\u00a0" for char in gap)
            # Once a given name and a surname are in, a new change of piece opens the next person.
            complete = len({piece.type for piece in group}) >= 2 and finding.type != group[-1].type
            if apart or complete:
                close()
        group.append(finding)
    close()
    return joined


def download(spec: ModelSpec) -> None:
    """Fetches the pinned revision into the model volume; the only step that goes online."""
    from huggingface_hub import snapshot_download

    log.info("Downloading %s at revision %s", spec.name, spec.revision[:12])
    files = FILES + PICKLE_FILES if spec.allow_pickle else FILES
    snapshot_download(repo_id=spec.name, revision=spec.revision, allow_patterns=files)
