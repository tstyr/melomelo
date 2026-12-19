# トラブルシューティング

| 観測 | 確認する場所 |
|---|---|
| コマンドが出ない | 専用アプリの Guild Install、`applications.commands`、`guildId`、`discord_commands_ready` ログ、実行者のチャンネル権限 |
| Bot が登録と配信を保留する | `preflight` の `discord/identity` と `discord/guild-member`、設定された `discordBotId`、Bot に割り当てたロールの Administrator |
| 通知が保留される | `discord_notification_retry` ログ、閲覧のメンバー上書き設定、専用 Bot の権限、ロールと Guild 所有者のアクセス、GitHub コラボレーター |
| GitHub 同期が停止した | `/status` の最終同期、対象 repo の選択、トークン期限、組織承認、必要な読み取り権限 |
| コラボレーター照会で拒否される | Fine-grained PAT の発行主体が対象 repo に push 可能であることと、`githubLogin` の対応 |
| 429 の後に更新が止まる | `retry_ms` と同期状態。API の時間指定と melo のバックオフが過ぎるまで待つ |
| ダッシュボードが空 | 実行者個人の権限に加え、ダッシュボード閲覧者全員のプロジェクト権限を確認 |
| MCP が起動しない | `ssh -T -o BatchMode=yes ...` の到達性、SSH 固定コマンド、鍵のアカウント、ソケットのパスとグループ、資格情報ハッシュ |
| SSH が認証前にタイムアウトする | サーバーのコンソールで指定 IP と既存 SSH の待受ポートを確認。`ss -ltn` で待受を確認し、接続元が指定の経路にいるか照合 |
| MCP がすぐ切断される | ブリッジの標準エラー。資格情報の失効または melo の再起動では終了コード 1 になる |
| Webhook が反映されない | `webhook_ready`・`webhook_signature_rejected`・`webhook_unavailable` のログ、`get_connection_status` の `last_webhook_at` と `pending_webhooks`。反映は定期同期でも行われる |
| DB 書き込みに失敗 | ディスク容量、`/var/lib/melo` の所有者とモード、`admin.js integrity`、同じ DB に対する別ボットの稼働有無 |

Linux の手動起動でソケットが残った場合は、別インスタンスが使用していないことを確認してからソケットファイルだけを整理します。systemd ではサービスライフサイクルに沿って `/run/melo` を管理します。
