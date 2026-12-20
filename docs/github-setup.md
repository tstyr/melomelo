# GitHub の設定

リポジトリ所有者、または対象への push 権限をすでに持つ管理者が Fine-grained personal access token を発行します。Resource owner と Repository access を確認して、運用対象のリポジトリだけを選びます。melo に渡すトークンの権限は以下の読み取りに限定します。トークンは期限を設定し、期限前に保護されたローカルファイルで更新します。

| 読み取り権限 | 操作 |
|---|---|
| Metadata | コラボレーターの確認。呼び出し元アカウントに対象への push 権限が必要 |
| Issues | Issue 一覧・本文・コメント |
| Pull requests | PR 一覧・本文・レビュー・コメント・変更ファイル |
| Actions | Actions のワークフロー実行結果 |
| Contents | リリース一覧、コミットの説明と変更ファイル |

`people[].githubLogin` には各 Discord ユーザー本人の GitHub ログインを登録します。メンバーは明示的な対応付けと GitHub のコラボレーター照会の両方で認可されます。発行主体のアカウントに push 権限があっても、melo のトークンの各スコープは読み取りのままにします。現版は1つのトークンで全有効プロジェクトにアクセスする構成です。トークンや組織承認を確認するには [トラブルシューティング](troubleshooting.md) を参照してください。[Fine-grained PAT の管理](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) · [コラボレーター照会](https://docs.github.com/en/rest/collaborators/collaborators#check-if-a-user-is-a-repository-collaborator) · [リリースの権限](https://docs.github.com/en/rest/releases/releases#list-releases)

## 詳細の取得とキャッシュ

`get_issue` は `detail: true` で本文とラベル、`comments_page` でコメントを返します。`get_pull_request` は本文と、`sections` で選んだレビュー・コメント・変更ファイル・コミットを返します。`get_commit` はコミットの説明と変更ファイルを返します。差分の本文は `include_patch: true` のときだけ含みます。続きがある場合は `next_page` に GitHub の次のページ番号が入ります。

すべての結果に `source`、`stale`、`fetched_at` が付きます。`source: "github"` は今回の照会で GitHub が返した内容です。`cache` は障害時に返す以前の取得分で、`fetched_at` はその取得時刻です。本文・コメント・差分はプロセスのメモリーにだけ保持し、SQLite には保存しません。

GET の応答は ETag とともに最大300件・8 MiB まで保持し、次回は `If-None-Match` を付けて照会します。502・503・504 と接続エラーは一度だけ再試行します。`get_connection_status` で利用枠の残り、304 の件数、待機中の時刻を確認できます。残りが上限の5%以下になると、定期同期はリセット時刻まで待ちます。[条件付きリクエスト](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api#use-conditional-requests-if-appropriate)

## Webhook（任意）

Webhook は定期同期を早めるための通知です。受信内容から通知や記録を直接作らず、対象プロジェクトの同期を最短10秒間隔で前倒しします。定期同期は常に動くため、Webhook が届かない場合も `pollSeconds` の間隔で反映されます。

1. `config` に `"webhook": { "port": 8787 }` を追加します。待受は `127.0.0.1` か `::1` に限定され、それ以外のアドレスは設定検査で拒否します。既定では待受しません。
2. 20文字以上のランダムな値を保護ファイルに置きます。systemd では drop-in に `LoadCredential=webhook.token:/etc/melo/webhook.token` を追加し、ローカルでは `MELO_WEBHOOK_TOKEN_FILE` を指定します。
3. GitHub の Webhook に同じ値を Secret として設定し、Content type は `application/json`、送信先のパスは `/github/webhook` とします。対象は Issues、Issue comments、Pull requests、Pull request reviews、Pull request review comments、Workflow runs、Releases、Pushes です。

GitHub から届く経路は管理者が用意します。melo はトンネル、ポート開放、ファイアウォールを設定しません。リバースプロキシを使う場合は HTTPS を終端し、このパスだけを転送してください。

署名（`X-Hub-Signature-256`）を本文の解析前に検証します。配信 ID と本文のハッシュを保存し、再配信と、別の ID を付けた再送を重複として扱います。同期に失敗した配信は未処理のまま残り、バックオフ後または再起動後の同期で処理します。[署名の検証](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)

この設定を追加した `projects.json` は alpha.4 以前では読み込めません。旧版に戻すときは `webhook` を取り除いてください。

## 通知の範囲

通常の通知は Issue の作成・クローズ・再オープン、PR の作成・レビュー可能化・マージ・クローズ・再オープン、レビュー依頼と結果、Actions の失敗と復旧、リリースの公開です。プロジェクトごとに `notifyUpdates: true` を指定すると、開いている Issue のタイトル・担当者の変更と、開いている PR のタイトル・先端コミットの変更を通知します。`notifySuccessfulRuns: true` を指定すると、復旧に該当しない CI 成功も通知します。従来の設定では両方とも `false` です。コメントや CI の途中経過は必要なときに GitHub または `/build` で確認できます。

ポーリングは REST API に保存された状態を比較します。ポーリング間に状態が戻った場合や、短時間で依頼と取り消しが発生した場合は検出できないことがあります。Issue と PR は最大50ページまで同期し、上限に達したときは前のカーソルを維持してエラーを記録します。Actions とリリースは直近100件を照会します。既知の未完了ビルドは一覧から外れても個別に確認します。初回同期より前の出来事は通知を抑制します。照会リストのページ番号は GitHub のページ単位です。Issue 一覧で PR が、レビュー待ち一覧で該当しない PR が除外されるため、後続ページに項目がある場合があります。[GitHub Issue API](https://docs.github.com/en/rest/issues/issues#list-repository-issues) · [PR レビュー API](https://docs.github.com/en/rest/pulls/reviews#list-reviews-for-a-pull-request) · [Actions API](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-repository)
