# Model Selection

## Purpose

Choose an available worker whose capabilities fit the delegated task, balancing
expected quality, latency, price, quota, and the cost of rework. The main agent
owns final acceptance; its model need not be more expensive than the worker.

## Discovery

1. Read `nexus subagent models` for what the installed CLIs offer now. A model
   does not need to be registered anywhere before it is used.
2. Use [model-catalog.md](model-catalog.md) for relative strength and cost. It is
   a dated guide; the live listing wins on availability, and current official
   pages win on price. Judge a model it does not mention from the listing's
   description and a small trial.
3. `nexus subagent resolve` checks the reference format only. When it matters
   whether the model can execute, run `nexus subagent doctor --model
   <backend:model> --smoke`.
4. Confirm required tools, context capacity, image capability, sandbox,
   threading, and reasoning effort for the actual work.

A model name, brand, or free tier is not evidence of task quality. Start with a
lightweight candidate when it meets the requirements. Choose a stronger or
specialized candidate directly when errors are costly or the task requires it.

## User constraints

Honor the user's backend, model, reasoning effort, launcher, and context-sharing
requirements. Report unmet constraints before substituting an execution path.
Quota or rate limits do not authorize silently replacing the requested model.
Use returned retry conditions and the current task contract to decide whether
waiting is appropriate.

Do not repeat account, transport, or backend failures by rotating models within
the same failing path. Inspect the primary error and current runtime version;
choose another backend only when allowed. Historical incident versions are not
current upgrade instructions.

## Match the task

- Extraction and repetitive checks: evaluate a lightweight worker with exact
  inputs and an observable acceptance condition.
- Ambiguous design or independent critique: prioritize reasoning and relevant
  domain ability; avoid giving the evaluator the expected conclusion.
- Image-dependent work: require image input support and access to actual assets.
- Code edits: require the named writable scope, suitable tools, and verification.
- Homogeneous batches: a representative trial can reveal capability or contract
  gaps before the whole batch is dispatched.

Do not pay for a trial that adds no useful information to a trivial task. Do not
delegate at all when communication and integration cost exceed the saved work.

## Antigravity execution

Use the official `agy` headless CLI with the signed-in account and native model IDs from `agy models`. Select the lightest suitable model and account for the separate Gemini and Claude/GPT quota groups. The launcher forwards `low|medium|high|xhigh|max` effort values. A headless approval denial is an execution constraint, not evidence of model quality.

## Acceptance

Record the actual execution path and model, observed result quality, relevant
cost/latency evidence, and any unmet requirement. Worker completion remains an
input to the main agent's read-back, not proof of domain acceptance.
