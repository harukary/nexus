# Model Catalog

Updated: 2026-12-23. A rough sense of strength and cost for choosing a worker.
It is not a list of what may be run: `nexus subagent models` is the source for
availability, and a model missing here can be used as-is.

Prices are public API list prices in USD per 1M tokens (input / output). Codex,
Claude Code and Antigravity normally run on subscriptions, so read them as
relative consumption, not as the bill. Antigravity has separate quota groups for
Gemini and for Claude/GPT.

Refresh this file when a listed family changes or the date is over about two
months old: check the official pages under Sources, and update the date.

## Codex (`codex:`)

| Model | Tier | Price | Use for |
|---|---|---|---|
| `gpt-6.3-astra` | strongest | 8 / 40 | cross-system bugs, hard implementation, independent review |
| `gpt-6.2-sol` | standard | 2 / 10 | everyday coding and writing |
| `gpt-6.1-terra` | light-standard | 1 / 5 | screenshots and charts, computer use, clear drafting |
| `gpt-6-luna` | light | 0.1 / 0.5 | extraction, summaries, focused checks in volume |

Older `astra` / `sol` versions stay listed; choose them only when asked.
Above 272K input tokens the whole request is priced higher.

## Claude Code (`claude:`)

| Model | Tier | Price | Use for |
|---|---|---|---|
| `fable` (Fable 5.2) | strongest | 8 / 40 | the most demanding reasoning and long agentic work |
| `opus` (Opus 5.6) | strong | 4 / 20 | design, complex coding, critique |
| `sonnet` (Sonnet 5.6) | standard | 2 / 10 | everyday implementation and review |
| `haiku` (Haiku 5.5) | light | 0.1 / 0.5 | high-volume extraction and checks (over 100K: 0.5 / 2.5) |

Aliases follow the newest model of a family. Pass a full ID such as
`claude:claude-opus-5-6` to pin one.

## Antigravity (`antigravity:`)

The `-low` to `-xhigh` suffix is the effort level of the same model.

| Model | Tier | Price | Use for |
|---|---|---|---|
| `gemini-4-carbon-*` | strongest Gemini | 4 / 20 | hard reasoning and software engineering |
| `gemini-4-neon-*` | strong | 3 / 15 | software engineering and knowledge work, faster |
| `gemini-helium-*` | standard, fast | 1.5 / 7.5 | parallel workers, high-volume and everyday tasks |
| `gemini-4-hydrogen-*` | light | 1.5 / 7.5 | simple tasks |
| `claude-opus-*`, `claude-sonnet-*` | as above | as above | draws on the Claude/GPT quota group |

`gemini-pro-orchestrator*` has no published price or positioning.

## OpenCode (`opencode:`)

`opencode-go/*` shares the OpenCode Go subscription ($10 or $40 per month), with
a monthly allowance per model. Estimated requests per 5 hours on the $10 plan are
the practical cost signal; fewer requests means a more expensive model. No common
strength ranking is published, so trial an unfamiliar model on a small task.

| Cost | Examples (requests per 5h) |
|---|---|
| high | `kimi-k3` (~100), `qwen3.8-max` (~160), `grok-4.7` (~170), `glm-5.4` (~200) |
| medium | `kimi-k3.1-pro` (~590), `deepseek-v4-pro` (~1,000), `glm-5.3` (~2,600), `minimax-m3` (~3,200) |
| low | `qwen3.8-flash` (~5,400), `glm-5.3-flash` (~6,300), `mimo-v2.6-flash` (~30,000), `deepseek-v4.1-flash` |

`opencode/*-free` and `*-contributor*` models cost nothing, but the provider may
retain prompts and some use them for training. Do not send private code or data
to them without the user's agreement. Other providers listed by OpenCode follow
their own billing.

## Sources

- https://developers.openai.com/api/docs/pricing and https://learn.chatgpt.com/docs/models
- https://platform.claude.com/docs/en/about-claude/pricing
- https://aistudio.google.com/docs/pricing and https://aistudio.google.com/docs/models
- https://opencode.ai/go and https://opencode.ai/docs/go/
