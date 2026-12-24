# Patterns for an outside view (Mirror / Counterfactual / Critic / Distill)

Four patterns for using a worker as an outside view on the main agent's judgment, not as a stand-in that produces the answer.
The delegation method and model choice follow `SKILL.md` and `model-selection.md`; this file only fixes what to ask for.

## When to use

- A decision rests on many assumptions and the risk of missing something is high
- Alternatives need comparing
- You want to abstract a lesson to prevent a failure from recurring
- A single viewpoint would leave bias in after-response or scheduled reflection

If the goal is a first-time reader's review (cold read), use `references/cold-read-review.md` of `ui-ux-design`. This file checks judgment; that one simulates the recipient.

## The four patterns

1. **Mirror**: make the assumptions, leaps, and missing information of the current proposal visible
2. **Counterfactual**: present another approach and compare its trade-offs with the adopted one
3. **Critic**: surface possible failures, gaps in explanation, and operational risks first
4. **Distill**: abstract lessons from a specific case into reusable principles

## Independent candidate generation and comparison

When different solutions to an important design, implementation method, or interpretation could change the outcome, give the same objective, constraints, inputs, and evaluation criteria and have candidates thought through independently. Do not pass the first adopted proposal or other workers' conclusions unnecessarily, and avoid steering toward a particular one. Ask for different structures or hypotheses, the conditions under which they hold, trade-offs, and grounds. If comparison needs several implementations, isolate their write targets and do not merge casually.

The aim is independent candidates and breadth of exploration; repeating the same question or adding models is not an outcome in itself. Compare under common verification conditions and organize the important differences, including candidates not adopted. When combining, check the contracts are consistent and verify the combination again.

## Critical review

For a review of an adopted candidate or a diff, give the same target revision, requirements, and impact range, and pick the important viewpoints: runtime failure, data, permissions, and concurrency, design complexity, and gaps in verification. Keep it read-only in general, and ask each finding for the location, the conditions under which it occurs, the contract actually broken, impact, grounds, and reproduction if possible.

The main agent merges duplicate findings, checks implementation against contract directly, and reproduces or refutes as needed. Agreement among workers is not proof of correctness. Recheck fixed findings under the same conditions. Minor changes may need only direct verification without an independent review.

## Integration rules

- Do not finalize worker output as is. The main agent integrates it, stating what was adopted, what was not, and why. Final responsibility stays with the main agent
- Decide by the quality of judgment (fit to requirements, safety, reproducibility, explainability) rather than tidiness of format
- Use workers to detect missing assumptions, not as an automatic evaluator
- Keep the adoption decisions and reasons for important alternatives and findings at a useful grain. Long goals use the existing execution ledger; do not require a separate management file for one-off decisions

## Output template

1. What the worker suggested (briefly)
2. What was adopted and why
3. What was not adopted and why
4. Final decision and how it is verified

Reference: Lauren Tan (poteto), arena and interrogate in [pstack](https://github.com/cursor/plugins/tree/main/pstack) (MIT). Its comparison of independent proposals and proof of findings are integrated into the existing delegation contract.
