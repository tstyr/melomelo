# alpha.4 統合候補の受け入れ記録

2026年12月17日 JST。Vostro の稼働版は `91d5b40` の alpha.4 です。

| 項目 | 今回の観測 |
| --- | --- |
| Vostro | systemd は有効、専用ユーザー `melo` で alpha.4 を稼働。`Restart=on-failure`、専用 journald 名前空間、バックアップタイマーを確認。切替は melo サービスだけを対象に実施。今回ホストは再起動していません。 |
| 実測 | alpha.4 の切替直後20秒は CPU 1コア当たり約1.45%、systemd のメモリー約96 MiB。同期確認後の DB ディレクトリ約492 KiB、バックアップのディレクトリ約1.9 MiB、稼働版約75 MiB。 |
| DB・バックアップ | 本番 DB のオンラインバックアップを別ファイルへ復元。スキーマ2→3のリハーサルで15テーブルを比較し、別のスキーマ2コピーを旧版で開きました。切替直前の設定と SQLite を root 限定で保存。本番 DB の schema 3 と整合性・外部キー、移行後のバックアップ成功を確認。 |
| Discord | 再発行済みトークンで Bot 認証とコマンドの準備完了を確認。本番 `/status` は alpha.4、Discord 接続中、自動通知停止中と応答。Guild と Bot の Administrator ロールは維持。通知先の全閲覧者の許可が取れていないため `discordDeliveryEnabled: false`。切替時に繰り越した34件は投稿していません。 |
| GitHub | リポジトリ限定の Fine-grained PAT に更新。両リポジトリの読み取りと共同開発者照合を通過し、両方の GitHub 同期状態がエラーなしになったことを Vostro で確認。 |
| SSH / MCP | Vostro は TCP 22、9393 は待受なし。両者用のアカウントで公開鍵、固定 MCP コマンド、パスワード認証無効を確認。haka の Codex CLI が LAN 経由で実際のサービスから両プロジェクトのメモリを読めました。 |
| Tailscale | haka の Windows と Vostro は稼働中だが別の Tailnet で、haka の一覧に Vostro は表示されない。既存 RDP ウィンドウと neruha の Windows のオンライン表示を確認し、端末・RDP・ポリシーは変更していない。 |
| 初期 Shared Memory | DesktopExtension の main、CI、Issue・PR に基づく5件と melo 自身の4件を別々のプロジェクトに登録。全件を読み戻し、移行後に melo のチェックポイントを第2版に更新。 |
| 代替試験 | Windows・WSL・Vostro の Node.js テスト各28件。隔離 SSH でホスト鍵を照合し、実際の Codex CLI・Claude Code で登録・修復・解除と他のMCP設定の保持を確認。1台で別資格情報を使った試験で、相互の Shared Memory と引き継ぎ、作業重複を確認。モデル応答はローカルフィクスチャ。 |

## 未検証または承認が必要な作業

- 許可済みの閲覧範囲でのダッシュボード投稿・更新、Issue・PR・CI の実際の通知、作業報告と引き継ぎの通知。現行アクセス制御により本番の投稿は保留。
- neruha 本人の端末操作の許可、Tailnet 経路と本人の鍵、実際の2台での相互取得・書き込み・重複・再接続。端末間の試験条件は [受け入れ手順](production-rollout.md#2-台での受け入れ) を参照。
- ホスト再起動、物理的なネットワーク切断、実際の2台に影響しない保守枠での回復試験。
