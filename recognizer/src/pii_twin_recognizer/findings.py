"""The finding returned by the service: the same shape as Finding in the TypeScript library."""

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
