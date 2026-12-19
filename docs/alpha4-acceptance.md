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

## 2026年12月19日 JST の共同開発者セットアップ

| 項目 | 確認結果 |
| --- | --- |
| Windows クライアント | 共同開発者の PC に `848615d` からビルドした melo Connect alpha.4 を導入し、接続プロフィールを読み込み済み。GitHub Releases と Actions に配布済み ZIP はありません。 |
| SSH 鍵とプロジェクト認可 | 提出された公開鍵の指紋を照合し、専用アカウントの MCP 固定コマンド付きの鍵として登録済み。本番設定で `desktop-extension` のメンバー権限と GitHub の共同開発者資格を確認し、SQLite でメモリ ID 1 の第1版を確認。共同開発者の PC からの SSH 認証とメモリ取得は未検証です。 |
| Tailscale | 端末共有と、共有先本人に対象サーバーの TCP 22 を許可する保存済みルールを確認。本番で共同開発者の PC からの SYN 5件を `tailscale0` で捕捉しました。 |
| Linux の待受と経路 | `sshd` が全 IPv4・IPv6 アドレスの TCP 22 で待受。サーバー自身から Tailscale アドレスの TCP 22 に接続して OpenSSH の応答を確認し、共同開発者への IPv4 の返信経路は `tailscale0` と確認しました。 |
| UFW | 読み込み済みのルールは管理 LAN からの TCP 22 を許可し、残りを明示的に `DROP`。共有先からの SYN は `tailscale0` に到達するため、この `DROP` に該当します。ファイアウォールの変更は管理者の承認待ちです。 |
| 双方向試験 | `tcpdump -i any` の起動を確認。共同開発者側の再試行で、SYN に対する SYN-ACK・RST と出力インターフェースを確認します。 |
| 回帰試験 | Windows、Node.js `24.13.0` で `npm test` を再実行し、28件成功。 |

承認後は、既存の拒否ルールより前に、`tailscale0` 上の承認済み端末からサーバーの TCP 22 だけを許可する例外を配置します。例外を入れたら、共有端末から TCP 接続、専用ユーザーの SSH 認証、MCP 登録、`desktop-extension` のメモリ ID 1 の取得を順に検証します。[切り分け手順](melo-connect-troubleshooting.md#tailscale-の-ping-が通り-ssh-がタイムアウトする場合)

## 未検証または承認が必要な作業

- 許可済みの閲覧範囲でのダッシュボード投稿・更新、Issue・PR・CI の実際の通知、作業報告と引き継ぎの通知。現行アクセス制御により本番の投稿は保留。
- 共同開発者本人の PC からの TCP 接続・SSH 認証、MCP 登録、実際の2台での相互取得・書き込み・重複・再接続。端末間の試験条件は [受け入れ手順](production-rollout.md#2-台での受け入れ) を参照。
- ホスト再起動、物理的なネットワーク切断、実際の2台に影響しない保守枠での回復試験。
