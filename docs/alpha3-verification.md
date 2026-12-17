# alpha.3 検証記録

2026年12月17日 JST。Vostro-270s の既存サービスで確認した結果と、ローカルの代替試験を記載します。

| 検証 | 観測結果 |
| --- | --- |
| Vostro の SSH と Tailscale | LAN の TCP 22 で鍵認証成功。TCP 9393 は待受なし。Vostro の Tailscale は接続中。この Windows から Vostro に対する Tailscale ping は `no matching peer`。neruha の Windows は既存の一覧に表示されたが TCP 3389 の疎通は未確認。既存の RDP プロファイルからの再接続試験は未実施。 |
| systemd と DB | `melo` で実行、自動起動有効。melo のメインプロセスを強制終了し、自動再起動、MCP ソケット、Discord コマンドの準備完了を確認。再起動後の SQLite 整合性と外部キーの検査を通過。 |
| バックアップ | Vostro でタイマーを有効化し、手動起動した oneshot が成功。作成したバックアップを別のファイルに復元し、整合性と外部キーを確認。スケジュール時刻での初回実行は未観測。 |
| melo の実測 | Vostro の alpha.2 本番プロセスを再起動後に計測。45秒平均 CPU は1コア当たり約0.079%、systemd の MemoryCurrent は約82 MiB。DB ディレクトリ約752 KiB、バックアップ合計約564 KiB、配置ディレクトリ約75 MiB、専用 journal は約4 MiB。 |
| 本番 Discord | melo 専用 Bot の認証と再起動後のスラッシュコマンド登録を確認。操作チャンネルは通過。ダッシュボードは別の Administrator ロール、通知・AI ログ先は閲覧範囲の確認で停止。既存構成では専用 Bot に明示した Administrator 許可がある。 |
| 本番 GitHub | DesktopExtension の公開 API の読み取りは成功。共同開発者照合と非公開 melomelo の読み取りは現行トークンで未通過。自動通知と本番 Shared Memory 登録は保留。 |
| 本番切り替え | alpha.3 候補を Vostro でビルドして別ディレクトリに配置。切替前の preflight で haka・neruha の DesktopExtension の共同開発者照合、非公開 melomelo の読み取りと Discord 通知先の閲覧確認が未通過となり、稼働版の alpha.2 を維持した。新版切替後の実地ロールバックは未検証。 |
| 利用者別 MCP | haka の Windows で SSH 上の MCP 初期化と一覧の応答を確認。GitHub 認可のため一覧に実プロジェクトが出ない。neruha の Discord メンバー照合、GitHub の DesktopExtension への書き込み権限、本人の GitHub 公開鍵による専用 SSH アカウント設定を確認。本人 PC からの接続は未確認。 |
| Windows セットアップ | Codex CLI と Claude Code に同一名で2回登録し、既存設定を保持する動作を確認。Codex は登録済み表示、Claude Code はフォルダ信頼が未設定なので接続の自己診断を保留。MCP プロトコルの疎通は独立した読み取り専用スクリプトで確認。 |
| 代替試験 | Windows と Vostro の Linux で各23件成功。SQLite と MCP SDK を利用し、2資格情報、認証失効、引き継ぎ、検索、通知先の分離、GitHub 503・429、Discord 応答喪失の再試行と重複抑止を検証した。 |
| AI 間の代替試験 | 1台の Windows にある Codex CLI と Claude Code を別の試験資格情報で使用。同一 Issue・重複パスで Claude Code に警告が返り、双方が相手の Shared Memory と引き継ぎを取得できた。モデルの応答はローカルフィクスチャを使用。 |

Linux ホスト再起動、Tailscale 切断と復旧、2台の PC での交代作業、許可された Issue・PR・CI の実イベント、ダッシュボードの実投稿・編集は未実施です。GitHub トークンと Discord 閲覧者の確認後に [受け入れ手順](testing.md) を使用します。

非公開リポジトリの GitHub-hosted CI は、超過課金が発生しない予算を管理者が確認してからリポジトリ変数 `MELO_ENABLE_HOSTED_CI` を `true` にすると実行されます。既定ではランナーを起動せず、受け入れには上記のローカルおよび Vostro の検証結果を使用できます。[GitHub Actions の課金条件](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
