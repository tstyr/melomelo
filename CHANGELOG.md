# Changelog

## Unreleased

- `build-connect.ps1` works without `-Output` in Windows PowerShell 5.1.

## 0.1.0-alpha.5 · 2026-12-20 · Pre-release

- GitHub issue, pull request, review, comment, changed file and commit details over MCP, with explicit freshness fields.
- Conditional GitHub requests, quota reporting, one retry for transient errors and Link-based pagination.
- Optional loopback webhook receiver with signature checks, duplicate suppression and polling fallback. SQLite schema 4.
- Structured MCP errors, a per-call deadline and `get_connection_status`. Existing tools keep their names and output.
- Shared Codex and Claude Code sessions: `list_sessions`, `get_session`, `sync_session` and states that never treat silence as completion. SQLite schema 5.
- `melo-agent`, an optional local agent with hook adapters for Claude Code and Codex. It is installed only in the scope the user picks.
- Task-aware `get_shared_context` with a token budget, ranked `search_memory`, importance, source, verification, contradictions and replaced specifications. SQLite schema 6.
- Optional meaning search through an embedding server on the same machine. Full text search keeps working without it.
- Conflict detection from real Git changes (`check_conflicts`) with lines, declarations, dependencies, migrations and shared settings. Discord notices are off by default.
- Shared tasks with dependencies, subtasks and history, stored requests between developers, handovers that need acceptance, and `draft_handoff`. SQLite schema 7.
- melo Connect shows the team's state, sets up session sharing and checks for new releases on request. `list_activity` supplies the recent changes of a project.
- `scripts/windows/build-connect.ps1` builds a byte-for-byte reproducible portable ZIP with SHA-256 sums. The programs are not code signed.
- Upgrade rehearsal and activation for any schema change, checked row by row. `melo-activate-schema-3.sh` is now `melo-activate-upgrade.sh`.
- `admin.js health` with a heartbeat, an optional timer that restarts a hanging service, and `npm run benchmark`.
- Security review: link text in Discord notices, more credential formats, IPv6 server names, private requests in handoff drafts, outdated handovers, connections per person, and links or network paths in repositories. See `docs/security-audit.md`.
- A list of every MCP tool in `docs/mcp-tools.md`, compared with the server by a test. The server now reports 0.1.0-alpha.5.
- Discord delivery can be paused for one project, and a renamed GitHub repository keeps its project ID and records once GitHub confirms that both names are the same repository.
- The MCP bridge exits when melo closes the connection. It could previously hang on Windows after a rejected credential.

## 0.1.0-alpha.4 · Candidate

- melo Connect for Windows with per-workspace SSH configuration, invitation application, host key verification, local AI client registration and diagnostic export.
- Discord invitation approval and revocation, separate Linux provisioning, reader/contributor roles, and SQLite schema 3.
- Persistent rate limiting for invitation attempts. SSH host key updates preserve the previous profile until atomic publication, and repair keeps a healthy MCP registration active.
- Repository-specific initial Shared Memory data, acceptance runbook and DesktopExtension handoff.
- Optional pause for Discord automated delivery while GitHub sync, MCP and ephemeral commands stay available.

Production upgrade, default-branch migration, OSS license choice and a formal release remain separate maintainer decisions.
