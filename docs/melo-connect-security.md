# melo Connect の安全設計とサーバー管理

## 招待から参加まで

1. melo の設定管理者が操作チャンネルで `/invite create` を実行します。本人の Discord アカウント、本人に確認した GitHub ログイン名、既存プロジェクト、権限、期限（5〜1,440分、既定120分）を指定します。コードと接続案内は対象者本人へ直接渡します。
2. 本人が `/invite request` で公開鍵を提出します。Bot は操作チャンネルと Guild、対象 Discord アカウント、期限を検証し、コードを一度だけ消費します。申請後の照会には返信の申請 ID を使います。
3. 管理者が `/invite approve` に申請 ID を指定し、melo が GitHub のコラボレーター権限を確認します。承認後に Linux 管理者が次を実行します。スクリプトは melo のサービスユーザーで承認状態を読み、制限付き SSH アカウントの設定後に権限を有効にします。

```sh
sudo bash deploy/melo-onboard.sh /usr/bin/node REQUEST_ID
```

操作チャンネルには申請者が Discord のアプリコマンドを使える必要があります。非公開リポジトリのダッシュボード・作業通知先は既存の閲覧チェックの対象です。

接続案内の添付には、`projects.json` のトップレベルに任意の `connect` 設定を追加します。`fingerprint` はサーバーの実際の公開ホスト鍵から確認し、招待する本人に別経路でも伝えます。

```json
{
  "connect": {
    "name": "Development team",
    "server": "melo.example.org",
    "port": 22,
    "fingerprint": "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
  }
}
```

## 権限と失効

- 招待コードは乱数で生成し、SQLite にはハッシュを保存します。コマンド応答は実行者のみに表示します。申請には公開鍵と招待コードだけを使用します。対象チャンネルでの申請は、形式不正を含めて同一 Discord アカウントにつき10分間に5回までです。試行回数は melo 再起動をまたいで保持され、期限切れのカウンターは自動整理します。
- `reader` は許可されたプロジェクトの共有情報を読めます。`contributor` は melo の作業、引き継ぎ、共有メモリを記録できます。GitHub 側の権限は既存の GitHub 管理で設定します。
- `/members` は招待状態を、`/revoke` は ID 単位の失効を扱います。失効後は接続済みのセッションからも、そのプロジェクトへの新規要求を拒否します。
- SSH 鍵は、同じ利用者の他プロジェクトにも使われる場合があります。鍵そのものを無効にするときは、Linux 管理者が対象アカウントの `authorized_keys` を確認し、バックアップのうえ該当鍵を外します。鍵を更新する場合は新しい承認済み申請と発行処理を使います。更新された鍵は同じサーバー上の他プロジェクトにも適用されます。既存の直接登録からの移行は管理者が別途計画します。
- SSH ログインには固有アカウントと鍵、`restrict,command="..."` の固定ブリッジを使います。パスワードとキーボード対話認証は無効です。接続元による `Match` を設定している場合は、実際の接続元でも `sshd -T -C` で検査してください。

## Windows の保護

アプリが生成する鍵は専用ディレクトリの Windows ACL で保護し、パスフレーズは設定しません。既存のパスフレーズ付き鍵を使う場合は本人の SSH agent で解除してください。設定は通常 `%LOCALAPPDATA%\melo-connect` に保存されます。ホスト鍵指紋を検証して固定し、OpenSSH の `StrictHostKeyChecking yes` を使用します。

AI クライアント設定のバックアップは制限付きのローカルフォルダーに保存します。元の設定に機密情報が含まれる場合があるため、管理者への共有には診断ログを使用してください。診断ログは状態コード、時刻、クライアントの状態だけを出力します。

## alpha.3 環境からの移行

alpha.4 は SQLite スキーマ3を使用します。メンテナンス時間帯を決め、alpha.3 の設定と整合性を確認済みの DB バックアップを別々に退避します。候補版の preflight を実行し、melo を停止して `/opt/melo/current` を alpha.4 に切り替えます。起動後は SQLite の整合性、Discord の操作コマンド、MCP を確認します。`melo-update.sh` はスキーマが変わる更新を自動で行いません。

alpha.3 に戻す場合は melo を停止し、alpha.4 の DB・WAL・SHM を退避します。alpha.3 の設定、スキーマ2のバックアップ、旧版のリンクを復元して起動します。alpha.4 の期間に記録した作業や招待をどの時点まで戻すかは運用者が確認します。[既存の復旧手順](deployment.md)

切り替え前に、同じサーバーで取得したオンラインバックアップのコピーで移行と復旧を試せます。このスクリプトは本番ファイルを変更せず、旧版で復旧用コピーを再オープンします。

```sh
bash deploy/melo-rehearse-upgrade.sh NODE PREVIOUS_RELEASE CANDIDATE_RELEASE VERIFIED_BACKUP
```

スキーマ2から3へ切り替える場合は、root 所有・モード600で準備した候補設定を渡せます。候補設定で preflight を通した後に melo だけを停止し、設定と停止時点の DB バックアップを保全します。新プロセスとコマンドの準備完了を確認できなければ旧版とバックアップへ戻ります。

```sh
sudo bash deploy/melo-activate-schema-3.sh NODE CANDIDATE_RELEASE CANDIDATE_CONFIG
```

## OSS ライセンス候補

MIT は再配布条件が短く、Apache-2.0 は明示的な特許許諾と表示条件があります。著作権者、依存関係、ブランド素材の扱いを確認してから、管理者がライセンスと公開可否を決めます。.NET ランタイムのライセンスと第三者通知を ZIP に同梱します。[MIT](https://choosealicense.com/licenses/mit/) · [Apache-2.0](https://choosealicense.com/licenses/apache-2.0/)
