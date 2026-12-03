"""Sanitising of user-controlled free text written into the Excel and Word reports.

Only text of user origin (file names, section/sector names, session notes, labels) goes
through these helpers; numbers and app-generated texts are never touched.
"""
from __future__ import annotations

import re
from typing import Any

# Characters XML 1.0 cannot carry: openpyxl raises ``IllegalCharacterError`` and
# python-docx/lxml ``ValueError`` on them. Tab, LF and CR are legal and kept.
_XML_ILLEGAL = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")
_FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")


def clean_text(value: Any) -> Any:
    """Return ``value`` without XML-illegal characters; non-strings pass through."""
    if isinstance(value, str):
        return _XML_ILLEGAL.sub("", value)
    return value


def formula_like(text: Any) -> bool:
    """True when a spreadsheet would read ``text`` as a formula (or a formula-prefix trick)."""
    return isinstance(text, str) and text.startswith(_FORMULA_PREFIXES)
