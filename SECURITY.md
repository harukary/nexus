# Security policy

## Reporting a vulnerability

Please do not open a public issue for a suspected vulnerability.

Report it privately through GitHub's "Report a vulnerability" button on the Security tab, or by email to nexus-support@harukary.com. Include the affected version or commit, the steps to reproduce and the impact. Remove tokens, credentials and personal data from anything you send.

We will acknowledge the report, investigate it and tell you what we plan to do. This is a small project and no response time is guaranteed.

## Supported versions

Only the latest release and the `main` branch receive fixes.

## Scope notes

Nexus runs coding agents on your own machine with the permissions you give them. The daemon is designed to be reached locally or over a private network such as Tailscale; do not expose it directly to the public internet. Behavior of the backend CLIs and model providers is governed by their own security policies.
