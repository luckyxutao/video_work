"""Traditional → Simplified Chinese conversion for saved names."""

from __future__ import annotations

try:
    import zhconv
except ImportError:  # keep the app usable if requirements weren't reinstalled
    zhconv = None


def to_simplified(text: str) -> str:
    """Return *text* with Traditional Chinese converted to Simplified.

    Text that is already Simplified (or not Chinese) is returned unchanged.
    """
    if not text or zhconv is None:
        return text
    try:
        return zhconv.convert(text, "zh-hans")
    except Exception:  # noqa: BLE001 - naming must never break a download
        return text
