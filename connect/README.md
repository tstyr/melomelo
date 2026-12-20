# melo Connect

On first launch, choose **Join a team** and open your `.melo-invite` file. Paste the verification code received from your administrator through a separate trusted channel, then follow the prompts to prepare your device, submit the Discord request, and check access after approval. Choose **Connect to an existing server** to use an existing profile and key. See the [onboarding and administrator guide](../docs/melo-connect-onboarding.md) for the Discord commands and fallback steps.

melo Connect is a portable Windows 11 x64 setup app for joining a melo workspace. It configures dedicated SSH access and registers a local STDIO MCP server with Codex CLI or Claude Code.

[日本語](README.ja.md) · [Server security and operations](../docs/melo-connect-security.md) · [Troubleshooting](../docs/melo-connect-troubleshooting.md)

1. Extract the portable ZIP and open `melo-connect.exe`. Ask the administrator for the connection profile, invitation code and designated Discord channel. Confirm the SSH host fingerprint through a trusted administrator channel.
2. Open **Join workspace** and load `melo-profile.json` or enter the supplied SSH details. Save the workspace and generate a dedicated key or select an existing OpenSSH key.
3. In **Workspaces**, copy your application and paste it into the `submission` option of `/invite request` in Discord. Share the returned request ID with the administrator. Use `/invite status` to check your request.
4. After approval and server setup, verify the connection. Use an existing LAN, approved SSH route or administrator-approved Tailscale access.
5. Open **AI clients** and register the client you use. Close melo Connect, restart your local AI client and check access with `list_projects`.

## Team overview

**Overview** shows who is online, AI sessions, work, tasks, overlapping changes, requests for you, issues, pull requests, CI, handoffs and recent activity. It refreshes every 60 seconds and with `F5`. The page only reads. If the melo server is older, the parts it lacks say so.

## Share your work

Open **Sharing**, choose a repository and press **Add hook** for the client you use. The page lists what is sent and what never is. See the [session sharing specification](../docs/session-agent.md) (Japanese).

- Nothing is shared by default. Only the repositories you add are shared.
- In Codex, open `/hooks` after adding the hook and trust `melo-agent`.
- Codex hooks cannot start from a path with spaces, so extract the ZIP to a folder without spaces.
- **Stop sharing** removes the setting and the hooks added to that repository.

## Updates and stored data

1. Use **Check for updates** in Settings, then download the ZIP from the release page.
2. Compare its SHA-256 (`Get-FileHash`) with the release page. The programs are not code signed.
3. Close melo Connect and your AI clients, then extract the ZIP.
4. If the folder changed, **Sharing** shows **Needs repair**. Press **Repair**.

Settings stay in `%LOCALAPPDATA%\melo-connect` across versions: connections, dedicated keys, appearance, shared repositories and copies of changed settings. Going back to an earlier version uses the same folder. To remove the app, remove the registrations and hooks first, then delete the extracted folder and this folder. This deletes your key, so joining again needs a new approval.

## Build and test

Use Windows 11 x64 and the .NET 10 SDK. The published application includes the .NET runtime. Use Windows OpenSSH Client and install your preferred local AI CLI before registering it.
`build-connect.ps1` puts both programs, the .NET license texts and `BUILD.json` into a ZIP and writes its SHA-256. The same commit and .NET SDK give the same ZIP, so others can check a published file.

```powershell
dotnet run --project connect/Melo.Connect.Tests
powershell -ExecutionPolicy Bypass -File scripts/windows/build-connect.ps1
```

The WPF application uses the separate `Melo.Connect.Core` library for setup logic. Linux and macOS clients can use the [existing SSH/STDIO instructions](../docs/mcp-setup.md). Codex Cloud requires a separate network and trust review. [Codex MCP documentation](https://developers.openai.com/codex/mcp)
