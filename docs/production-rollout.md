# Midnight Atelier での導入確認

対象は melo v0.1.0-alpha.4 の統合候補です。Linux の導入、更新、バックアップと復元は [systemd の手順](deployment.md)、スキーマ2から3への切り替えは [メンテナンス更新](melo-connect-security.md#alpha3-環境からの移行) を使用します。

## 本番の受け入れ条件

| 項目 | 確認方法 |
| --- | --- |
| Discord | 本番と同じ設定と専用 Bot で preflight を通し、指定 Guild に登録済みのコマンドを確認します。許可されたチャンネルで `/status` を実行し、ダッシュボードの初回投稿と次回更新が同じメッセージになることを確認します。 |
| 通知 | GitHub トークンの対象を `tstyr/DesktopExtension` と `tstyr/melomelo` に絞り、Actions、Contents、Issues、Pull requests を読み取りに設定します。両リポジトリの preflight、初回の過去通知抑制、許可された試験イベントの Issue・PR・CI 通知、再取得時の重複抑止を確認します。 |
| 共同開発 | `tstyr` と `neruha` の別々の SSH 鍵と個別資格情報で接続し、`list_projects` で各担当範囲を確認します。承認された検証範囲で work、Shared Memory、引き継ぎを保存し、別の利用者と別のクライアントで同じ ID を取得します。 |
| 復旧 | systemd の自動起動を確認します。保守時間にホスト再起動とネットワーク切断を試し、復旧後に重複送信がないことを確認します。別ファイルでバックアップを検査し、復元訓練は隔離した構成で行います。 |

`discordAllowAdministrator` の既定は `false` です。既存の Bot に対する明示許可を解除する場合は、先に Discord で対象チャンネルの閲覧・投稿・埋め込み・履歴閲覧権限とコマンド登録を点検します。Bot の権限変更後、明示許可を `false` に戻してから preflight を再実行します。人間の Administrator はチャンネルの閲覧制限を越えられるため、ダッシュボードと非公開通知先では管理者を含む実際の閲覧者を確認します。チャンネル判定が失敗したときは設定と意図した閲覧者を照合します。[Discord の権限仕様](https://docs.discord.com/developers/topics/permissions)

## GitHub のブランチ移行案

1. 既定の `feat/melo-alpha.1` を起点として [#1](https://github.com/tstyr/melomelo/pull/1)、[#4](https://github.com/tstyr/melomelo/pull/4)、[#5](https://github.com/tstyr/melomelo/pull/5)、[#6](https://github.com/tstyr/melomelo/pull/6) の親子関係を `git merge-base --is-ancestor BASE HEAD` で検査します。起点に候補を `git merge-tree --write-tree` で統合したツリーが候補の `HEAD^{tree}` と等しいことを確認します。
2. 旧枝と作者履歴を保持するため squash・rebase・force push は使いません。受け入れと承認後に依存順のマージコミットを使います。各 PR 後に次の PR の差分を確認し、必要な場合は次の PR を取り込み済みの枝に付け替えます。同じコミットを追加で cherry-pick しないでください。
3. 全 PR の統合結果と同じコミットを指す `main` を作り、必須チェック、ブランチ保護、既存 PR のリンクを確認します。管理者の承認後に既定ブランチを `main` に切り替えます。
4. 実機検証を終え、正式リリースの承認を得てからタグとリリースを作成します。

[GitHub の既定ブランチ変更手順](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-branches-in-your-repository/changing-the-default-branch)

## 残件の Issue 案

| タイトル案 | 完了条件 |
| --- | --- |
| 本番の GitHub 読み取りトークンを検証する | 本番 preflight で両リポジトリの読取と共同開発者照合が成功し、許可済み試験通知を一度受け取る。 |
| Midnight Atelier の melo 権限を絞る | 閲覧可能な実アカウントを確認し、明示 Administrator 許可を解除した状態で preflight、コマンド、ダッシュボードと通知が動く。 |
| 共同開発者2人の MCP を受け入れ確認する | 既存のネットワーク経路で各自が接続し、Codex と Claude Code で同一記録を取得できる。各自のアクセス境界と資格情報の失効手順を確認する。 |
| 自宅サーバーの復旧訓練を行う | ホスト再起動とネットワーク復帰後の自動復旧、バックアップ復元、通知の重複抑止を記録する。 |
| GitHub の既定ブランチを main に移行する | 承認された手順を実施し、PR #1、旧ブランチ、コミット履歴、必須チェックを確認する。 |

## 本番が保留の場合

候補は別のリリースディレクトリでビルド・検証し、稼働中の `/opt/melo/current`、本番データと接続先は運用に継続使用します。GitHub の照合か Discord の閲覧確認が失敗すると、melo の認可と自動配送が失敗を明示します。設定だけで最小権限を証明できない場合は、Discord 側で実際の管理者・チャンネル上書きを確認してください。試験投稿に使うリポジトリ、Issue、チャンネルは合意のうえで固定します。

`discordDeliveryEnabled: false` は、Discord のダッシュボード、自動通知、作業通知の新規キュー登録を止めます。Discord 認証・実行者限定のコマンド、GitHub 同期、MCP は有効です。この構成の preflight は停止を明示し、自動投稿先の許可を判定しません。再開前に候補設定を `true` にして本来の全 preflight を実行し、既に残っている通知を送るかどうかを確認します。既定値は `true` です。

## 2 台での受け入れ

| ケース | 合格条件 |
| --- | --- |
| A · 参加 | neruha 本人が確認した端末・Tailscale 経路で melo Connect を開き、プロフィールを読み込み、本人の鍵で接続を確認します。接続後 Claude Code へ登録し、他の登録が保持されることを確認します。 |
| B / C · 双方向 | 許可された試験の `desktop-extension` で、各自が `start_work`、`save_memory`、`save_handoff` を実行し、相手の `get_memory` と `get_handoff` で同じ ID と試験記述を取得します。完了後に `finish_work` を実行します。 |
| D · 分離 | 両端の `list_projects` を比較します。neruha の `get_shared_context` に `melomelo` を指定すると拒否されること、試験記録の作者が本人に一致することを確認します。 |
| E · 重複 | 同じ試験 Issue または重複した相対パスを使い、二人目の `start_work` の `warnings` に先行する作業 ID が含まれることを確認します。 |
| F · 復旧 | melo Connect を閉じて AI クライアントを再起動し、SSH→MCP を再初期化して同じ記録を取り出します。経路の切断は既存 RDP に影響しない端末・保守枠でのみ試します。 |

先に `test-melo-connection.ps1` と MCP の一覧・認可を確認します。モデルを使う操作や、本番のデータに試験記録を作る操作は許可された試験範囲に限ります。
