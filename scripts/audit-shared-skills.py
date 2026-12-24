#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter
from pathlib import Path

MAX_DESCRIPTION_CHARS = 300
MAX_SKILL_LINES = 250
MAX_SKILL_BYTES = 20 * 1024 * 1024
MAX_FILE_BYTES = 5 * 1024 * 1024
BINARY_SUFFIXES = {'.png', '.jpg', '.jpeg', '.webp', '.avif', '.mp3', '.mp4', '.woff', '.woff2', '.ttf', '.otf'}
RESTRICTED_MARKERS = (
    'these are not for commercial usage',
    'cyberpunkreplica.ttf',
    'fan-kit non-commercial',
    'personal-use license',
)
RESIDUE_NAMES = {'.DS_Store'}


def parse_frontmatter(text: str) -> dict[str, str]:
    if not text.startswith('---\n'):
        return {}
    end = text.find('\n---\n', 4)
    if end < 0:
        return {}
    result: dict[str, str] = {}
    for line in text[4:end].splitlines():
        if line.startswith((' ', '\t')) or ':' not in line:
            continue
        key, value = line.split(':', 1)
        value = value.strip().strip('"').strip("'")
        result[key.strip()] = value
    return result


def skill_paths(root: Path) -> list[Path]:
    return sorted(path for path in root.rglob('SKILL.md') if '.system' not in path.parts)


def referenced_paths(text: str) -> set[str]:
    found: set[str] = set()
    for match in re.finditer(r'`((?:\./)?(?:references|scripts|templates|assets)/[^`\n]+)`', text):
        candidate = match.group(1).strip().rstrip('.,:;)')
        if any(token in candidate for token in ('<', '>', '*', '$', '...')):
            continue
        found.add(candidate[2:] if candidate.startswith('./') else candidate)
    return found


def audit(root: Path, *, profile: str = 'shared') -> tuple[list[str], list[str]]:
    errors: list[str] = []
    warnings: list[str] = []
    names: Counter[str] = Counter()
    skills = skill_paths(root)

    if not skills:
        if profile == 'project':
            return errors, warnings
        return [f'no SKILL.md files under {root}'], warnings

    for skill_file in skills:
        skill_dir = skill_file.parent
        rel = skill_dir.relative_to(root)
        text = skill_file.read_text(encoding='utf-8', errors='replace')
        meta = parse_frontmatter(text)
        name = meta.get('name', '')
        description = meta.get('description', '')
        if not name or not description:
            errors.append(f'{rel}: missing name/description frontmatter')
            continue
        names[name] += 1
        if skill_dir.name != name:
            errors.append(f'{rel}: directory name {skill_dir.name!r} != skill name {name!r}')
        if len(description) > MAX_DESCRIPTION_CHARS:
            message = f'{rel}: description is {len(description)} chars (max {MAX_DESCRIPTION_CHARS})'
            if profile == 'shared':
                errors.append(message)
            else:
                warnings.append(message)
        lines = text.count('\n') + 1
        if lines > MAX_SKILL_LINES:
            message = f'{rel}: SKILL.md is {lines} lines (max {MAX_SKILL_LINES})'
            if profile == 'shared':
                errors.append(message)
            else:
                warnings.append(message)
        if profile == 'shared':
            if (skill_dir / 'README.md').exists():
                errors.append(f'{rel}: root README.md is not part of the shared Skill contract')
            ui_metadata = skill_dir / 'agents' / 'openai.yaml'
            if not ui_metadata.exists():
                errors.append(f'{rel}: missing agents/openai.yaml')
            else:
                ui_text = ui_metadata.read_text(encoding='utf-8', errors='replace')
                for required in ('display_name:', 'short_description:', 'default_prompt:'):
                    if required not in ui_text:
                        errors.append(f'{rel}: agents/openai.yaml missing {required}')

        file_sizes: dict[Path, int] = {}
        for candidate in skill_dir.rglob('*'):
            if not candidate.is_file():
                continue
            try:
                file_sizes[candidate] = candidate.stat().st_size
            except FileNotFoundError:
                continue
        files = list(file_sizes)
        total_bytes = sum(file_sizes.values())
        if total_bytes > MAX_SKILL_BYTES:
            errors.append(f'{rel}: total size is {total_bytes} bytes (max {MAX_SKILL_BYTES})')
        for path in files:
            file_rel = path.relative_to(root)
            file_size = file_sizes[path]
            if path.name in RESIDUE_NAMES or '__pycache__' in path.parts or path.suffix == '.pyc':
                errors.append(f'{file_rel}: generated residue is not allowed')
            if file_size > MAX_FILE_BYTES:
                errors.append(f'{file_rel}: file is {file_size} bytes (max {MAX_FILE_BYTES})')
                continue
            if path.suffix.lower() in {'.md', '.txt', '.json', '.yaml', '.yml', '.js', '.mjs', '.cjs', '.ts', '.py', '.sh'}:
                lowered = path.read_text(encoding='utf-8', errors='ignore').lower()
                for marker in RESTRICTED_MARKERS:
                    if marker in lowered:
                        errors.append(f'{file_rel}: restricted-use marker {marker!r}')

        binaries = [path for path in files if path.suffix.lower() in BINARY_SUFFIXES]
        if binaries and not (skill_dir / 'references' / 'asset-provenance.md').exists():
            license_like = any(path.name.lower().startswith(('license', 'notice', 'credits')) for path in files)
            if not license_like:
                errors.append(f'{rel}: binary assets require references/asset-provenance.md or retained license/notice files')

        for reference in referenced_paths(text):
            if profile == 'project' and not reference.startswith('references/'):
                continue
            target = skill_dir / reference
            if not target.exists():
                errors.append(f'{rel}: referenced path does not exist: {reference}')

        refs_dir = skill_dir / 'references'
        if refs_dir.exists():
            package_roots: list[Path] = []
            package_manifest = refs_dir / 'package-boundaries.json'
            if package_manifest.exists():
                import json
                payload = json.loads(package_manifest.read_text(encoding='utf-8'))
                for package in payload.get('packages', []):
                    package_root = refs_dir / str(package)
                    if not package_root.is_dir():
                        errors.append(f'{rel}: package boundary does not exist: {package}')
                        continue
                    package_roots.append(package_root)
            max_depth = 0
            for path in files:
                if not path.is_relative_to(refs_dir):
                    continue
                matching = [package_root for package_root in package_roots if path.is_relative_to(package_root)]
                base = max(matching, key=lambda candidate: len(candidate.parts)) if matching else refs_dir
                max_depth = max(max_depth, len(path.relative_to(base).parts))
            if max_depth > 6:
                warnings.append(f'{rel}: reference depth is {max_depth}; add a real package boundary or flatten the tree')

    for name, count in sorted(names.items()):
        if count > 1:
            errors.append(f'duplicate {profile} Skill name {name!r}: {count} copies')

    return errors, warnings


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', default='global/skills')
    parser.add_argument('--profile', choices=('shared', 'user', 'project'), default='shared')
    parser.add_argument('--json', action='store_true')
    parser.add_argument('--strict', action='store_true')
    args = parser.parse_args()
    root = Path(args.root).resolve()
    errors, warnings = audit(root, profile=args.profile)
    repo_root = Path(__file__).resolve().parents[1]
    repo_system_copy = repo_root / '.agents' / 'skills' / '.system'
    if repo_system_copy.exists():
        errors.append(f'{repo_system_copy}: Codex-owned system Skills must not be mirrored into repo-local Skills')
    skills_count = len(skill_paths(root))
    failed = bool(errors or (args.strict and warnings))
    if args.json:
        print(json.dumps({
            'status': 'failed' if failed else 'ok',
            'root': str(root),
            'profile': args.profile,
            'strict': args.strict,
            'skillsCount': skills_count,
            'errorsCount': len(errors),
            'warningsCount': len(warnings),
            'errors': errors,
            'warnings': warnings,
        }, ensure_ascii=False, indent=2))
        return 1 if failed else 0
    for warning in warnings:
        print(f'WARN {warning}')
    for error in errors:
        print(f'NG   {error}', file=sys.stderr)
    if failed:
        print(f'failed with {len(errors)} error(s) and {len(warnings)} warning(s)', file=sys.stderr)
        return 1
    print(f'OK   audited {skills_count} {args.profile} Skills with {len(warnings)} warning(s)')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
