#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

TEXT_SUFFIXES = {'.md', '.txt', '.json', '.yaml', '.yml', '.js', '.mjs', '.cjs', '.ts', '.py', '.sh'}
DEPRECATED_MARKERS = (
    'nexusctl context build',
    'context:build',
    'context:sync:refresh:shared',
    'context:sync:check:shared',
    'sync-haru-global',
    'sync-global',
)
RETIRED_PRIVATE_MARKERS = (
    'run-on-air',
    'sync-air-exec-host',
    'air-browser.sh',
    'air-computer.sh',
    'air-nexus.sh',
    'air-mobile.sh',
    'air-shell.sh',
    'dual-host-runbook',
    'mini-air-ssh-exec',
    'macbook-air-exec-host',
    'mac-mini-deploy',
)
LEGACY_PUBLIC_MAPPING = 'manifest/' + 'workspace-' + ''.join(map(chr, (115, 101, 99, 114, 101, 116, 115))) + '.json'
MUTATION_SKILLS = {
    'browser', 'computer', 'mobile', 'nexus-bitwarden', 'nexus-ops',
    'context-management', 'nexus-goal', 'subagents',
}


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
        result[key.strip()] = value.strip().strip('"').strip("'")
    return result


def iter_text_files(root: Path):
    if not root.exists():
        return
    for path in sorted(root.rglob('*')):
        if path.is_file() and path.suffix.lower() in TEXT_SUFFIXES:
            yield path


def skill_files(root: Path) -> list[Path]:
    if not root.exists():
        return []
    return sorted(path for path in root.rglob('SKILL.md') if '.system' not in path.parts)


def local_references(text: str) -> set[str]:
    refs: set[str] = set()
    for match in re.finditer(r'`((?:\./)?(?:references|scripts|templates|assets|agents)/[^`\n]+)`', text):
        candidate = match.group(1).strip().rstrip('.,:;)')
        if any(token in candidate for token in ('<', '>', '*', '$', '...')):
            continue
        refs.add(candidate[2:] if candidate.startswith('./') else candidate)
    return refs


def headings(text: str) -> list[str]:
    return [value.strip().lower() for value in re.findall(r'^#{2,3}\s+(.+)$', text, re.MULTILINE)]


def has_heading(values: list[str], terms: tuple[str, ...]) -> bool:
    return any(any(term in value for term in terms) for value in values)


def audit(common_root: Path, user_root: Path) -> tuple[list[str], list[str], dict[str, int]]:
    errors: list[str] = []
    warnings: list[str] = []
    counts = {'commonSkills': len(skill_files(common_root)), 'privateUserSkills': len(skill_files(user_root))}

    for label, root in (('common', common_root), ('private_user', user_root)):
        for skill_file in skill_files(root):
            text = skill_file.read_text(encoding='utf-8', errors='replace')
            name = parse_frontmatter(text).get('name', skill_file.parent.name)
            rel = skill_file.relative_to(root)
            for reference in local_references(text):
                if not (skill_file.parent / reference).exists():
                    errors.append(f'{label}:{rel}: referenced path does not exist: {reference}')

            if name in MUTATION_SKILLS:
                section_names = headings(text)
                safety_section_names = [value for value in section_names if 'output' not in value]
                if not has_heading(section_names, ('boundary', 'scope', '対象', '目的', 'route', 'entry', 'ownership', 'source of truth', '位置づけ', '使いどころ')):
                    warnings.append(f'{label}:{rel}: mutation-capable Skill has no explicit Boundary/Scope section')
                if not has_heading(safety_section_names, ('safety', 'guardrail', 'rule', '安全', 'gate', 'lock', 'sandbox', 'principle', 'contract', '先に守る')):
                    warnings.append(f'{label}:{rel}: mutation-capable Skill has no explicit Safety/Guardrail section')
                if not has_heading(section_names, ('completion', 'output', 'evidence', '完了', '成果')):
                    warnings.append(f'{label}:{rel}: mutation-capable Skill has no explicit Completion/Output section')

        for path in iter_text_files(root):
            text = path.read_text(encoding='utf-8', errors='replace')
            rel = path.relative_to(root)
            skill_dir = (root / rel.parts[0]).resolve() if len(rel.parts) >= 2 else root.resolve()
            if path.suffix.lower() == '.md':
                for match in re.finditer(r'\[[^\]\n]*\]\(([^)\n]+)\)', text):
                    target = match.group(1).strip().split(' ')[0].strip('<>')
                    url = urlsplit(target)
                    if not url.path or url.scheme or url.netloc or target.startswith('/'):
                        continue
                    if any(token in target for token in ('$', '<', '>', '*', '...')):
                        continue
                    resolved_target = (path.parent / unquote(url.path)).resolve()
                    line = text.count('\n', 0, match.start()) + 1
                    if not resolved_target.exists():
                        errors.append(f'{label}:{rel}:{line}: Markdown link does not exist: {target}')
                    elif not resolved_target.is_relative_to(skill_dir):
                        errors.append(f'{label}:{rel}:{line}: cross-skill relative Markdown link escapes Skill directory: {target}')
            lowered = text.lower()
            for marker in DEPRECATED_MARKERS:
                if marker.lower() in lowered:
                    errors.append(f'{label}:{rel}: deprecated Context command or route: {marker}')

            # Managed options precede the page command.
            eval_command = re.compile(r'\bnexus\s+browser\s+(?:(?:--[a-z-]+\s+\S+)\s+)*eval\b')
            for line_no, line in enumerate(text.splitlines(), start=1):
                for match in eval_command.finditer(line):
                    invocation = match.group()
                    if '--unsafe true' not in invocation:
                        errors.append(f'{label}:{rel}:{line_no}: browser arbitrary-script command lacks --unsafe true')
                    if '--confirm-action true' not in invocation:
                        errors.append(f'{label}:{rel}:{line_no}: browser arbitrary-script command lacks --confirm-action true')

            if path.name == 'openai.yaml' and re.search(r'^\s*short_description:.*\.\.\.', text, re.MULTILINE):
                errors.append(f'{label}:{rel}: agents/openai.yaml short_description is truncated with ellipsis')

            if label == 'common':
                if LEGACY_PUBLIC_MAPPING in text:
                    errors.append(f'common:{rel}: deleted public workspace mapping path is still referenced')
                for username in sorted(set(re.findall(r'/Users/([A-Za-z0-9._-]+)', text))):
                    errors.append(f'common:{rel}: concrete macOS user path leaks shared identity: /Users/{username}')
                if path.suffix.lower() == '.md':
                    for email in sorted(set(re.findall(r'(?<![<\w.-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}', text))):
                        domain = email.rsplit('@', 1)[1].lower()
                        if domain not in {'example.com', 'example.org', 'example.net'}:
                            errors.append(f'common:{rel}: concrete account identity in shared Markdown: {email}')
            else:
                for marker in RETIRED_PRIVATE_MARKERS:
                    if marker.lower() in lowered:
                        errors.append(f'private_user:{rel}: retired host route remains active: {marker}')

    return errors, warnings, counts


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--common-root', default='global/skills')
    parser.add_argument('--user-root', default='~/.nexus/user/skills')
    parser.add_argument('--json', action='store_true')
    parser.add_argument('--strict', action='store_true')
    args = parser.parse_args()

    common_root = Path(args.common_root).expanduser().resolve()
    user_root = Path(args.user_root).expanduser().resolve()
    errors, warnings, counts = audit(common_root, user_root)
    failed = bool(errors or (args.strict and warnings))
    payload = {
        'status': 'failed' if failed else 'ok',
        'commonRoot': str(common_root),
        'userRoot': str(user_root),
        **counts,
        'errorsCount': len(errors),
        'warningsCount': len(warnings),
        'errors': errors,
        'warnings': warnings,
    }
    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        for warning in warnings:
            print(f'WARN {warning}')
        for error in errors:
            print(f'NG   {error}', file=sys.stderr)
        if not failed:
            print(f"OK   audited Skill content common={counts['commonSkills']} private_user={counts['privateUserSkills']} warnings={len(warnings)}")
    return 1 if failed else 0


if __name__ == '__main__':
    raise SystemExit(main())
