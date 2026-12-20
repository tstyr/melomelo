# Security

Use GitHub's private vulnerability reporting if enabled. Otherwise contact the repository maintainer through an agreed private channel with a concise reproduction and affected version. Keep credentials, database contents, private key material and account-specific records out of public issues and PRs.

Report which boundary is affected: invitation, GitHub authorization, project access, Discord audience, SSH/MCP, or deployment. Prefer test data and add authorization coverage with the fix. If a credential was exposed, notify the maintainer so the owner can revoke or rotate it.

Read the [server and client security design](docs/melo-connect-security.md) and the [existing access model](docs/security.md).
