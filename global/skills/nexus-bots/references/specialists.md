# Create a specialist Bot

Do not create Bots autonomously from a wake. Only create a specialist Bot or rename another Bot when the user explicitly requests it. Check whether an existing Bot can cover the responsibility first. Never directly access or modify another Bot's `MEMORY.md`, chat history, or operational data.

1. Confirm the smallest useful Project scope and available tools. Write a short `AGENTS.md` describing the role, expected outcomes, permitted reversible actions, approval boundaries, when to report, the Bot's model routing policy (usual backend and model, when to escalate to a stronger one, plan-tier and quota/saving rules — overriding the [Home routing baseline](../SKILL.md)), and initial Automations.
2. Create the Bot with its instructions and verify its entry in overview.

```bash
nexus bot create --name "<name>" --slug "<slug>" --projects "<project-id,...>" --agents-md "<instructions>"
```

3. Ask the user to open the new Home and start the specialist. Creation leaves its first turn pending user input. The specialist sets up and verifies its own approved Automations using the [Automation procedure](automations.md).
