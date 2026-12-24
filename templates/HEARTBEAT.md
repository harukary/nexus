# HEARTBEAT.md
#
# heartbeat operational guidance (agent-editable)
# - this file is read on each heartbeat tick.
# - empty file or comments-only means "no heartbeat guidance".
#
# example:
# - report runtime health, outstanding jobs, and concrete incidents with evidence.
# - check the current scheduled obligations and whether downstream work is complete.
# - escalate an operational blocker only when the observed condition warrants it.
# - do not run conversation reflection or self-improvement during heartbeat.
# - do not edit AGENTS, Skills, Prompts, or project code from a heartbeat.
