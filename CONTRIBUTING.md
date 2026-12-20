# Contributing to melo

Check the repository's `AGENTS.md` and the target issue before editing. Share the affected areas with the other developer when a project, schema, deployment or Discord route is shared.

- Run `npm ci` and `npm test` for server changes. For Windows client changes also run `dotnet run --project connect/Melo.Connect.Tests`.
- Document the environment used for live tests. Test unauthorized project access and distinguish production, isolated fixtures, GitHub CI and manual UI checks.
- Keep account-specific data, credentials, production configuration, application state and database copies outside Git. Scan commits for secret material before pushing.
- Use the [shared AI work procedure](docs/ai-workflow.md) when MCP is available. GitHub Issues and PRs remain the coordination path during outages.
- See [deployment](docs/deployment.md), [production acceptance](docs/production-rollout.md) and [security reporting](SECURITY.md).
