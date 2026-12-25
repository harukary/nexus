# Contributing

Thank you for your interest in Nexus. Issues and pull requests are welcome in English or Japanese.

## Project stance

Nexus is an author-led, opinionated open-source project. The local-first runtime and protocol in this repository are maintained under the MIT License. We welcome issues and pull requests, but may decline changes that do not fit the project's direction or maintenance scope.

## Before you start

For anything larger than a small fix, open an issue first that states the problem and the goal. Report security problems privately as described in [SECURITY.md](SECURITY.md).

## Development

Requires Node.js 22.13+ and pnpm 10+.

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm test
pnpm build
pnpm context:audit:public
```

Client applications live in `apps/` and are installed with `pnpm --dir apps install --frozen-lockfile`. The repository layout and change rules are in [AGENTS.md](AGENTS.md). If you change a state or lifecycle contract covered by the models in `tests/formal/`, also run `pnpm verify:formal --gate` (requires Java 17+).

## Pull requests

External changes come in through pull requests. Maintainers may push directly to `main`, so rebase on the latest `main` before requesting review.

- Keep each pull request focused and describe how you verified it.
- Do not include secrets, personal paths, account IDs, logs or databases.
- Contributions are accepted under the MIT License in [LICENSE](LICENSE). Only submit work you have the right to license.
