# GitHub の設定

リポジトリ所有者、または対象への push 権限をすでに持つ管理者が Fine-grained personal access token を発行します。Resource owner と Repository access を確認して、運用対象のリポジトリだけを選びます。melo に渡すトークンの権限は以下の読み取りに限定します。トークンは期限を設定し、期限前に保護されたローカルファイルで更新します。

| 読み取り権限 | 操作 |
|---|---|
| Metadata | コラボレーターの確認。呼び出し元アカウントに対象への push 権限が必要 |
| Issues | Issue 一覧・詳細 |
| Pull requests | PR 一覧・詳細・レビュー |
| Actions | Actions のワークフロー実行結果 |
| Contents | リリース一覧 |

`people[].githubLogin` には各 Discord ユーザー本人の GitHub ログインを登録します。メンバーは明示的な対応付けと GitHub のコラボレーター照会の両方で認可されます。発行主体のアカウントに push 権限があっても、melo のトークンの各スコープは読み取りのままにします。現版は1つのトークンで全有効プロジェクトにアクセスする構成です。トークンや組織承認を確認するには [トラブルシューティング](troubleshooting.md) を参照してください。[Fine-grained PAT の管理](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) · [コラボレーター照会](https://docs.github.com/en/rest/collaborators/collaborators#check-if-a-user-is-a-repository-collaborator) · [リリースの権限](https://docs.github.com/en/rest/releases/releases#list-releases)

## 通知の範囲

通常の通知は Issue の作成・クローズ・再オープン、PR の作成・レビュー可能化・マージ・クローズ・再オープン、レビュー依頼と結果、Actions の失敗と復旧、リリースの公開です。プロジェクトごとに `notifyUpdates: true` を指定すると、開いている Issue のタイトル・担当者の変更と、開いている PR のタイトル・先端コミットの変更を通知します。`notifySuccessfulRuns: true` を指定すると、復旧に該当しない CI 成功も通知します。従来の設定では両方とも `false` です。コメントや CI の途中経過は必要なときに GitHub または `/build` で確認できます。

ポーリングは REST API に保存された状態を比較します。ポーリング間に状態が戻った場合や、短時間で依頼と取り消しが発生した場合は検出できないことがあります。Issue と PR は最大50ページまで同期し、上限に達したときは前のカーソルを維持してエラーを記録します。Actions とリリースは直近100件を照会します。既知の未完了ビルドは一覧から外れても個別に確認します。初回同期より前の出来事は通知を抑制します。照会リストのページ番号は GitHub のページ単位です。Issue 一覧で PR が、レビュー待ち一覧で該当しない PR が除外されるため、後続ページに項目がある場合があります。[GitHub Issue API](https://docs.github.com/en/rest/issues/issues#list-repository-issues) · [PR レビュー API](https://docs.github.com/en/rest/pulls/reviews#list-reviews-for-a-pull-request) · [Actions API](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-repository)
