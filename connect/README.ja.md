# melo Connect

初回は「チームに参加する」から `.melo-invite` を開きます。新形式の招待発行、本人確認、既存接続の再利用は [参加・管理者ガイド](../docs/melo-connect-onboarding.md) を参照してください。以下の JSON 手順は、旧 Bot や登録済みアカウントとの接続にも使えます。

Windows 11 x64 向けのポータブルなセットアップアプリです。専用の SSH 鍵を管理し、melo をローカルの Codex CLI や Claude Code に登録できます。

[English](README.md) · [サーバー管理者向け](../docs/melo-connect-security.md) · [トラブルシューティング](../docs/melo-connect-troubleshooting.md)

## 共同開発へ参加する

1. ポータブル ZIP を展開し、`melo-connect.exe` を起動します。招待した管理者から接続案内、招待コード、melo の操作チャンネルを受け取ります。ホスト鍵の SHA256 指紋は、管理者が確認した別経路でも確かめます。
2. **参加ウィザード**で `melo-profile.json` を読み込みます。JSON がない場合は、指定されたサーバー名、ポート、SSH アカウント、ホスト鍵指紋を入力します。
3. **ワークスペース**で専用鍵を作るか、既存の鍵を選びます。招待コードを入力したら **参加申請をコピー**し、Discord の `/invite request` の `submission` に貼り付けます。返信の申請 ID を管理者に伝えます。`/invite status` で期限や承認・発行の状況を確認できます。
4. 管理者から発行済みと連絡があったら **接続を確認**します。Tailscale を使う場合は既存アプリでログインし、必要な端末共有を管理者に依頼します。既存の LAN や許可済み SSH 経路も使えます。
5. **AI 連携**で利用するクライアントを登録します。melo Connect を閉じて、AI クライアントを開き直します。`list_projects` に対象プロジェクトが表示されることを確認します。Claude Code でフォルダの信頼が求められた場合は本人が判断します。

既に制限付き SSH アカウントがある利用者は、管理者から受け取った接続案内と既存の鍵で接続検査に進めます。

## ビルドと検証

Windows 11 x64、.NET 10 SDK、OpenSSH Client を使います。配布物には .NET ランタイムを同梱します。SSH と AI クライアントは Windows 上にあるものを使用します。

```powershell
dotnet run --project connect/Melo.Connect.Tests
dotnet publish connect/Melo.Connect/Melo.Connect.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:DebugType=None -o publish/connect
```

接続処理は `Melo.Connect.Core`、WPF は `Melo.Connect` に置いています。Linux と macOS は [既存の SSH / STDIO 手順](../docs/mcp-setup.md) を使用してください。Codex Cloud は別の実行環境とネットワークを使い、今回のローカル登録の試験には含めていません。[Codex の MCP](https://developers.openai.com/codex/mcp)
