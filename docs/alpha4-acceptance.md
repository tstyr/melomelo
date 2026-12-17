# alpha.4 統合候補の受け入れ記録

2026年12月17日 JST。過去の結果と今回の確認を区別しています。

| 項目 | 今回の観測 |
| --- | --- |
| Vostro | systemd は有効、専用ユーザー `melo` で alpha.2 を稼働中。`Restart=on-failure`、専用 journald 名前空間、バックアップタイマーを確認。今回ホストは再起動していません。 |
| 実測 | CPU は1コア当たり0.028%（21.8秒間、preflight・バックアップ実行時）、systemd のメモリー約81.4 MiB。DB ディレクトリ約1,020 KiB、バックアップ合計760 KiB、稼働版75 MiB、専用 journal 約4 MiB。 |
| バックアップ | 本番 DB のオンラインバックアップを別ファイルへ復元。SQLite 整合性・外部キーを確認。過去の運用試験で melo プロセスの強制終了からの再起動も確認済み。 |
| Discord | 再発行済みトークンで本番 Bot を認証済み。既存のコマンド登録9件を取得。ダッシュボードは運営2名が閲覧でき、通知チャンネルには対象外の閲覧者もいた。Guild の Administrator ロールを維持し、非公開プロジェクトの投稿を保留。 |
| GitHub | Vostro の現行トークンで DesktopExtension の公開項目は取得できた。共同開発者照合と非公開 melomelo の読み取りは未通過。GitHub 側では neruha に DesktopExtension の write 権限があり、melomelo の権限はないことを確認。 |
| SSH / MCP | Vostro は TCP 22、9393 は待受なし。両者用のアカウントで公開鍵、固定 MCP コマンド、パスワード認証無効を確認。haka から LAN 経由で MCP の初期化と24ツールを取得。プロジェクトは GitHub 認可が未通過。 |
| Tailscale | haka の Windows と Vostro は稼働中だが別の Tailnet で、haka の一覧に Vostro は表示されない。既存 RDP ウィンドウと neruha の Windows のオンライン表示を確認し、端末・RDP・ポリシーは変更していない。 |
| 初期 Shared Memory | DesktopExtension の main、CI、Issue・PR を読み取り、5件の入力を更新。melo 用に4件を別プロジェクトへ用意。投入前の入力検証済み。 |

## 未検証または承認が必要な作業

- GitHub トークン更新後の本番プロジェクト取得と Shared Memory 初期登録。旧版の環境が引き続き動いていることと、候補のリリースに切り替えられることを分けて確認する。
- 許可済みの閲覧範囲でのダッシュボード投稿・更新、Issue・PR・CI の実際の通知、作業報告と引き継ぎの通知。現行アクセス制御により本番の投稿は保留。
- neruha 本人の端末操作の許可、Tailnet 経路と本人の鍵、実際の2台での相互取得・書き込み・重複・再接続。端末間の試験条件は [受け入れ手順](production-rollout.md#2-台での受け入れ) を参照。
- ホスト再起動、物理的なネットワーク切断、実際の2台に影響しない保守枠での回復試験。
