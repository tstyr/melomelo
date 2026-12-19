# Codex と Claude Code の接続

両方の CLI はローカル STDIO サーバーを起動できます。melo のクライアント側コマンドは `ssh -T` です。Linux 側で専用のブリッジが起動し、`/run/melo/mcp.sock` に接続します。認証済みの接続で actor ID が確定し、ツールの引数で変更することはできません。［Codex］と［Claude Code］は作業者の申告ラベルです。

[Codex の MCP 設定](https://developers.openai.com/codex/mcp) · [Claude Code の STDIO 設定](https://code.claude.com/docs/en/mcp#option-3-add-a-local-stdio-server)

## Linux 側の準備

既存の SSH 到達経路を確認します。2人それぞれに固有の SSH 鍵と専用アカウントを割り当て、対象アカウントだけを `melo-bridge` グループに含めます。SSH 管理者が公開鍵のみでログインできるようにし、公開鍵ごとに固定コマンドを設定します。既存 SSH 設定を変更する場合は管理者の承認を受け、変更前に現行のログインを維持したまま `sshd -t` で検査します。

次は `melo-haka` のローカルパス例です。2人目には別のアカウントとファイルパスを使います。コマンドの標準出力は、設定 JSON の `people[].mcpTokenHash` にコピーするハッシュだけです。ファイルにはトークンが直接書き込まれます。

Vostro と同じディレクトリ構成の Linux では、本人と照合した公開鍵と Discord ユーザー ID を使い、既存プロジェクトに利用者を追加できます。GitHub の対象リポジトリへの権限も確認します。次の例は Discord の Guild メンバーであること、OpenSSH のパスワード設定、melo の設定を検証し、対象の専用アカウントと melo の設定を更新します。

```sh
sudo bash deploy/melo-add-mcp-user.sh /usr/bin/node melo-member GITHUB_LOGIN DISCORD_USER_ID desktop-extension /path/to/verified-key.pub
```

```sh
sudo -u melo-haka /usr/bin/node /opt/melo/current/dist/src/admin.js credential /home/melo-haka/melo.credential
```

対象者の `authorized_keys` の公開鍵行を以下の形式にします。

```text
restrict,command="/usr/bin/node /opt/melo/current/dist/src/bridge.js /run/melo/mcp.sock /home/melo-haka/melo.credential" ssh-ed25519 PUBLIC_KEY_HERE
```

専用アカウントでパスワードや制限なしの鍵が使えないこと、`restrict` により転送と PTY が無効であることを確認します。ホスト鍵の指紋を管理者から確認し、利用者は信頼済みのホストをそれぞれの SSH 設定に登録します。ブリッジ利用者へ Discord・GitHub の資格情報を渡す必要はありません。[OpenSSH の authorized_keys 書式](https://man.openbsd.org/sshd.8#AUTHORIZED_KEYS_FILE_FORMAT)

## 各クライアント

Windows では PowerShell 7.2 以降の導入スクリプトを利用できます。初回接続用のホスト鍵は管理者が別経路で案内し、ローカルの `known_hosts` に登録します。SSH の秘密鍵と OS の SSH agent は各利用者が管理します。

```powershell
$connection = @{
    Server = 'VOSTRO_TAILNET_HOST'
    Port = 22
    SshUser = 'YOUR_MCP_USER'
    IdentityFile = "$env:USERPROFILE\.ssh\id_ed25519_melo"
}
.\scripts\windows\test-melo-connection.ps1 @connection -ProjectId desktop-extension
.\scripts\windows\setup-codex.ps1 @connection
.\scripts\windows\setup-claude.ps1 @connection
```

接続検査は MCP の初期化、プロジェクト一覧、指定した共有コンテキストの読み取りまで実行します。登録済みの名前がある場合は設定を維持します。別経路で並行して設定する場合は `-Name melo-lan` などの別名を使います。`-Ssh`、`-KnownHostsFile`、`-HostKeyAlias` で利用中の SSH 環境に合わせられます。
Git for Windows などで専用の SSH agent を使用する場合は、必要に応じて `-SshAgentSocket` にエージェントソケットのパスを指定します。Claude Code のフォルダ信頼は本人が確認してください。

`melo-haka@atelier-home` を利用者ごとのアカウントと既存ホスト名に置き換えます。Windows で `ssh` が検出されない場合は OpenSSH クライアントのフルパスを指定します。`ssh-agent` に解除済みの鍵を登録するか、自動起動時にも操作を求めない鍵設定を使います。

```sh
codex mcp add melo -- ssh -T -o BatchMode=yes melo-haka@atelier-home
codex mcp list

claude mcp add --scope user --transport stdio melo -- ssh -T -o BatchMode=yes melo-haka@atelier-home
claude mcp list
```

一覧に melo が表示されたら、各クライアントで `list_projects` を呼びます。許可済みの検証プロジェクトで片方が `start_work` と `save_handoff` を実行し、もう片方が `get_handoff` で同じ記録を参照します。書き込みでは再送用の `request_id` を指定します。ネットワーク経路が未整備の場合はローカル試験を利用できます。Codex Cloud は Linux 側への既存経路と資格情報を共有しないため、この構成での接続は対象外です。

## ツール

全ツールの入力と内容は [MCP ツールの一覧](mcp-tools.md) にあります。

## エラーと互換性

失敗した呼び出しは `isError: true` と、`structuredContent.error` に `code`、`message`、`retryable` を返します。入力エラーでは `fields` に項目名と理由が入り、入力値は含みません。`content` のテキストにも同じメッセージが入ります。

| code | 意味 |
| --- | --- |
| `invalid_input` | 形式、文字数、秘密情報の検査に不合格 |
| `not_available` | 対象が存在しないか、権限がない。両者は区別しない |
| `conflict` | 版、状態、または `request_id` が現在の記録と合わない |
| `timeout` | 30秒以内に完了しなかった。書き込みは同じ `request_id` と入力で再送する |
| `internal` | melo 側の処理エラー |

`get_connection_status` は版、スキーマ、対応機能（`features`）、同期状態、GitHub の利用枠を返します。新しいツールを使うクライアントは `features` を確認し、ない場合は従来のツールだけを使います。既存のツール名、引数、成功時の形式は維持しています。

サーバーが接続を閉じるとブリッジは標準エラーに理由を示し、終了コード 1 で終わります。クライアントが入力を閉じた場合は 0 です。

クライアントの登録解除は `codex mcp remove melo` または `claude mcp remove melo --scope user` で行います。サーバー側で失効させるには `mcpTokenHash` を削除またはローテーションして melo を再起動し、該当 SSH 鍵の制限付きエントリも取り除きます。melo の再起動で既存の MCP セッションが終了します。
