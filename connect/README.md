# melo Connect

On first launch, choose **Join a team** and open your `.melo-invite` file. Paste the verification code received from your administrator through a separate trusted channel, then follow the prompts to prepare your device, submit the Discord request, and check access after approval. Choose **Connect to an existing server** to use an existing profile and key. See the [onboarding and administrator guide](../docs/melo-connect-onboarding.md) for the Discord commands and fallback steps.

melo Connect is a portable Windows 11 x64 setup app for joining a melo workspace. It configures dedicated SSH access and registers a local STDIO MCP server with Codex CLI or Claude Code.

[日本語](README.ja.md) · [Server security and operations](../docs/melo-connect-security.md) · [Troubleshooting](../docs/melo-connect-troubleshooting.md)

1. Extract the portable ZIP and open `melo-connect.exe`. Ask the administrator for the connection profile, invitation code and designated Discord channel. Confirm the SSH host fingerprint through a trusted administrator channel.
2. Open **Join workspace** and load `melo-profile.json` or enter the supplied SSH details. Save the workspace and generate a dedicated key or select an existing OpenSSH key.
3. In **Workspaces**, copy your application and paste it into the `submission` option of `/invite request` in Discord. Share the returned request ID with the administrator. Use `/invite status` to check your request.
4. After approval and server setup, verify the connection. Use an existing LAN, approved SSH route or administrator-approved Tailscale access.
5. Open **AI clients** and register the client you use. Close melo Connect, restart your local AI client and check access with `list_projects`.

## Build and test

Use Windows 11 x64 and the .NET 10 SDK. The published application includes the .NET runtime. Use Windows OpenSSH Client and install your preferred local AI CLI before registering it.

```powershell
dotnet run --project connect/Melo.Connect.Tests
dotnet publish connect/Melo.Connect/Melo.Connect.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:DebugType=None -o publish/connect
```

The WPF application uses the separate `Melo.Connect.Core` library for setup logic. Linux and macOS clients can use the [existing SSH/STDIO instructions](../docs/mcp-setup.md). Codex Cloud requires a separate network and trust review. [Codex MCP documentation](https://developers.openai.com/codex/mcp)
