"""The finding returned by the service: the same shape as Finding in the TypeScript library."""

import unicodedata
from dataclasses import dataclass


@dataclass(frozen=True)
class Finding:
    # Offsets count Unicode characters (code points), [start, end).
    start: int
    end: int
    type: str
    score: float
    source: str

    def to_json(self) -> dict:
        return {"start": self.start, "end": self.end, "type": self.type, "score": self.score, "source": self.source}


def _edge(char: str) -> bool:
    return char.isspace() or unicodedata.category(char).startswith("P")


def trim_edges(text: str, start: int, end: int) -> tuple[int, int]:
    """Drops spaces and punctuation at the edges; keeps the final dot of an abbreviation ("Ltd.", "S.p.A.")."""
    while start < end and _edge(text[start]):
        start += 1
    while start < end and _edge(text[end - 1]):
        if text[end - 1] == "." and _abbreviation(text[start:end - 1]):
            break
        end -= 1
    return start, end


def _abbreviation(before: str) -> bool:
    word = before.split()[-1] if before.split() else ""
    return word != "" and word[-1].isalpha() and ("." in word or len(word) <= 4)
