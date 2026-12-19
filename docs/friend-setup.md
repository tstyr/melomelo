# 共同開発者向けのセットアップ

用意するものは Codex CLI または Claude Code、既存の SSH 経路、あなた専用の SSH 鍵です。サーバー管理者から SSH のユーザー名、ホスト名、ポート、ホスト鍵の指紋、melo のプロジェクト ID を受け取ってください。渡すのは公開鍵です。サーバー上であなた専用の melo 資格情報を設定するため、クライアント側で Bot トークンを入力する手順はありません。

## SSH の確認

管理者指定の値で SSH の別名を登録します。Windows は PowerShell で `Get-Command ssh` を実行し、OpenSSH クライアントを確認します。設定ファイルは `%USERPROFILE%\.ssh\config` です。Linux と macOS はターミナルの `ssh -V` と `~/.ssh/config` を使います。

```text
Host melo-atelier
  HostName SERVER_PROVIDED_BY_ADMIN
  Port PORT_PROVIDED_BY_ADMIN
  User YOUR_MCP_USER
  IdentityFile ~/.ssh/YOUR_PRIVATE_KEY
  IdentitiesOnly yes
  BatchMode yes
```

サーバー管理者が別経路で示したホスト鍵指紋を初回接続時に照合します。暗号化された秘密鍵の場合は各OSの SSH agent でアンロックします。固定コマンドの接続はシェルを開かず、STDIO で MCP を受け付けます。リモートからの既存接続経路が必要です。接続先が自宅LANのアドレスの場合、LAN外からは管理者指定の既存経路を使用します。

## MCP の登録と初回操作

以下は Windows PowerShell、Linux、macOS の共通コマンドです。

```sh
codex mcp add melo -- ssh -T -o BatchMode=yes melo-atelier
codex mcp list

claude mcp add --scope user --transport stdio melo -- ssh -T -o BatchMode=yes melo-atelier
claude mcp list
```

各クライアントを開き直し、`list_projects` と `get_shared_context` で担当プロジェクトを確認します。試験用プロジェクトが指定されている場合は、その範囲で `save_memory` を一度実行し、もう片方のクライアントで `get_memory` を使って同じ ID を参照します。通常の作業では [共通運用テンプレート](ai-workflow.md) を使用します。

登録解除は `codex mcp remove melo` または `claude mcp remove melo --scope user` です。鍵を紛失した場合は管理者に連絡して SSH 鍵と melo の個別資格情報を失効します。[Codex の MCP](https://developers.openai.com/codex/mcp) · [Claude Code の STDIO](https://code.claude.com/docs/en/mcp#option-3-add-a-local-stdio-server)
