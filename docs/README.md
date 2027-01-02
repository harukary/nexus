# Documentation

These are the current specifications and contracts of HARUKARY Nexus. Start with
[Architecture and product contract](master.md). For installation, see the
[repository README](../README.md) and [Setup](setup.md).

## Architecture

- [Architecture and product contract](master.md)
- [Multi-client architecture](multi-client-interface-architecture.md)
- [Backend harness contract](backend-harness-contract.md)
- [Thread execution ownership](thread-execution-ownership.md)
- [Shared Thread history](unified-history-spec.md)

## Execution

- [Thread input queue](input-queue.md)
- [Goals](nexus-goal-design.md)
- [Background and Subagent execution](task-execution.md)
- [Task run lifecycle](task-run-lifecycle.md)
- [Automation](automation.md)
- [Scheduled execution history](scheduled-executions.md)
- [Efficiency controls](efficiency-design.md)

## Context and extensions

- [Context source and backend publication](context-management.md)
- [Context loading and instruction ownership](context-loading-patterns.md)
- [Skills ownership, scope and distribution](skills.md)
- [Native lifecycle Hook packages](hooks.md)
- [MCP connections](mcp.md)
- [MCP connection management](mcp-connection-management.md)
- [OpenCode configuration isolation](opencode-config-isolation.md)

## Host, clients and operations

- [Host management](host-management.md)
- [Secret configuration](bitwarden-setup.md)
- [Managed Chrome profiles](browser-profiles.md)
- [Native runtime monitoring](monitoring-spec.md)
- [Threads & Bots usage analytics](design/usage-analytics.md)
- [CLI input and output contract](cli-output-contract.md)
- [Client presentation and information hierarchy](async-ui-design.md)
- [Pages: read-only HTML previews](pages.md)

## Verification

- [Releasing](releasing.md)
- [Testing and release verification](testing-strategy.md)
- [Formal verification](formal-verification.md)
