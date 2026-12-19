# Midnight Atelier での導入確認

対象は melo v0.1.0-alpha.2 と [PR #1](https://github.com/tstyr/melomelo/pull/1) です。Linux の導入、更新、バックアップと復元には [systemd の手順](deployment.md) を使用します。

## 本番の受け入れ条件

| 項目 | 確認方法 |
| --- | --- |
| Discord | 本番と同じ設定と専用 Bot で preflight を通し、指定 Guild に登録済みのコマンドを確認します。許可されたチャンネルで `/status` を実行し、ダッシュボードの初回投稿と次回更新が同じメッセージになることを確認します。 |
| 通知 | GitHub トークンの対象を `tstyr/DesktopExtension` と `tstyr/melomelo` に絞り、Actions、Contents、Issues、Pull requests を読み取りに設定します。両リポジトリの preflight、初回の過去通知抑制、許可された試験イベントの Issue・PR・CI 通知、再取得時の重複抑止を確認します。 |
| 共同開発 | `tstyr` と `neruha` の別々の SSH 鍵と個別資格情報で接続し、`list_projects` で各担当範囲を確認します。承認された検証範囲で work、Shared Memory、引き継ぎを保存し、別の利用者と別のクライアントで同じ ID を取得します。 |
| 復旧 | systemd の自動起動を確認します。保守時間にホスト再起動とネットワーク切断を試し、復旧後に重複送信がないことを確認します。別ファイルでバックアップを検査し、復元訓練は隔離した構成で行います。 |

`discordAllowAdministrator` の既定は `false` です。既存の Bot に対する明示許可を解除する場合は、先に Discord で対象チャンネルの閲覧・投稿・埋め込み・履歴閲覧権限とコマンド登録を点検します。Bot の権限変更後、明示許可を `false` に戻してから preflight を再実行します。人間の Administrator はチャンネルの閲覧制限を越えられるため、ダッシュボードと非公開通知先では管理者を含む実際の閲覧者を確認します。チャンネル判定が失敗したときは設定と意図した閲覧者を照合します。[Discord の権限仕様](https://docs.discord.com/developers/topics/permissions)

## GitHub のブランチ移行案

1. `feat/melo-alpha.2` から `feat/melo-alpha.1` を向く PR #1 をレビューし、受け入れ結果を確認します。移行直前に両ブランチの先端と PR の状態を記録します。
2. マージの承認後、履歴を残すマージコミットで PR #1 を取り込みます。マージコミットが選べない場合は、現在のブランチと PR を維持した状態で方法を確認します。
3. マージ結果と同じコミットを指す `main` を作り、履歴、必須チェック、ブランチ保護を確認します。承認後に既定ブランチだけを `main` に切り替え、PR #1 と既存ブランチへのリンクを確認します。旧ブランチは保持します。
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
