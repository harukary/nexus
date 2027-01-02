"""Recognize Skill-local inline paths for both Skill audits."""
from __future__ import annotations

import re
from pathlib import Path

INLINE_PATH = re.compile(r'`((?:\./)?(?:references|scripts|templates|assets|agents)/[^`\n]+)`')
SKILL_OWNER = re.compile(r'`([\w-][\w.-]*)`\s*([（(])\s*$')
REPO_OWNER = re.compile(r'(?:対象\s*repo\s*の\s*|\btarget\s+repo(?:sitory)?\s+)$', re.IGNORECASE)


def externally_owned(line: str, match: re.Match, name: str, roots: tuple[Path, ...]) -> bool:
    prefix = line[:match.start()]
    if REPO_OWNER.search(prefix):
        return True
    owner = SKILL_OWNER.search(prefix)
    if not owner or owner[1] == name:
        return False
    closing = '）' if owner[2] == '（' else ')'
    return line[match.end():].lstrip().startswith(closing) and any(
        (root / owner[1] / 'SKILL.md').is_file() for root in roots
    )


def local_references(text: str, name: str, roots: tuple[Path, ...]) -> set[str]:
    refs: set[str] = set()
    for line in text.splitlines():
        for match in INLINE_PATH.finditer(line):
            candidate = match.group(1).strip().rstrip('.,:;)')
            if any(token in candidate for token in ('<', '>', '*', '$', '...')):
                continue
            # An explicit ./ is always local. Qualifiers apply to one path only.
            if not candidate.startswith('./') and externally_owned(line, match, name, roots):
                continue
            refs.add(candidate.removeprefix('./'))
    return refs
