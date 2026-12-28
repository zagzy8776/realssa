"""Trigram similarity — a tiny, dependency-free fuzzy matcher."""
from __future__ import annotations


def _trigrams(s: str) -> set[str]:
    padded = f"  {s} "
    if len(padded) < 3:
        return {padded}
    return {padded[i:i + 3] for i in range(len(padded) - 2)}


def trigram_similarity(a: str, b: str) -> float:
    if not a or not b:
        return 0.0
    ta, tb = _trigrams(a), _trigrams(b)
    inter = len(ta & tb)
    union = len(ta | tb)
    return inter / union if union else 0.0
