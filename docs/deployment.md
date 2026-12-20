# 自宅 Linux での導入

以下は systemd 249 以降を備えた Linux の例です。導入前に OS、CPU、RAM、空き容量、Node.js を実機で確認します。x86-64 では Node.js 24 の配布バイナリの対応を確認し、既存 Node.js との共存が必要なら専用パスを使用してください。専用パスを使用するときは unit の `ExecStart` と SSH 固定コマンドの Node.js パスを合わせます。

```sh
cat /etc/os-release
uname -m
lscpu
free -h
df -h /opt /var
/usr/bin/node --version
/usr/bin/node -e "console.log(new (require('node:sqlite').DatabaseSync)(':memory:').prepare('SELECT sqlite_version() AS version').get())"
systemctl --version
```

## インストール

1. リリース候補のソースを取得し、一般ユーザーで `npm ci`、`npm test`、`npm prune --omit=dev` を実行します。Node.js 24 用の依存関係がロックファイルから導入されます。ビルド済みの `dist/src` と `node_modules` を含む配置先を `/opt/melo/releases/v0.1.0-alpha.2` にし、ファイルを root 所有・他ユーザー書き込み不可にします。`/opt/melo/current` はそのリリースを指すシンボリックリンクとします。
2. 既存の同名ユーザー・グループがないことを確認し、専用ユーザーを作成します。設定ディレクトリは root 専用です。データ用 `/var/lib/melo` とソケット用 `/run/melo` は unit が用意します。

   ```sh
   sudo groupadd --system melo-bridge
   sudo useradd --system --gid melo-bridge --home-dir /nonexistent --shell /usr/sbin/nologin melo
   sudo install -d -m 0700 /etc/melo
   cp config/projects.example.json config/projects.json
   # エディターで設定を入力し、次にローカル検証する。
   npm run config:check -- config/projects.json
   sudo install -m 0600 config/projects.json /etc/melo/projects.json
   ```

3. トークンを一つずつ端末で非表示入力します。入力がファイルに入るようにし、シェル引数にトークンを含めないでください。

   ```sh
   sudo bash -c 'umask 077; read -rs -p "Discord token: " melo_token; printf "\n"; test -n "$melo_token" && printf "%s\n" "$melo_token" > /etc/melo/discord.token'
   sudo bash -c 'umask 077; read -rs -p "GitHub token: " melo_token; printf "\n"; test -n "$melo_token" && printf "%s\n" "$melo_token" > /etc/melo/github.token'
   ```

4. `discordBotId` に melo 専用 Bot のユーザー ID を設定し、読み取り専用の事前検査を実行します。Bot ID と Guild、Discord の閲覧制限、GitHub の API とメンバーのコラボレーター権限を確認できます。事前検査は設定や GitHub データを変更せず、Discord に投稿しません。

   ```sh
   sudo systemd-run --wait --pipe --collect --unit=melo-preflight \
     -p User=melo -p Group=melo-bridge \
     -p LoadCredential=projects.json:/etc/melo/projects.json \
     -p LoadCredential=discord.token:/etc/melo/discord.token \
     -p LoadCredential=github.token:/etc/melo/github.token \
     /usr/bin/node /opt/melo/current/dist/src/preflight.js
   ```

5. unit を設置して検証します。起動時に melo は設定された Guild にコマンドを登録し、ダッシュボードを送信または更新します。初回は許可された対象を指定してください。

   ```sh
   sudo install -m 0644 deploy/systemd/melo.service /etc/systemd/system/melo.service
   sudo systemd-analyze verify /etc/systemd/system/melo.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now melo.service
   systemctl status melo.service --no-pager
   sudo journalctl -u melo.service -n 50 --no-pager
   ```

サービスは `LoadCredential` で資格情報を読み込みます。開発機で直接起動する場合は `.env.example` の設定ファイルと資格情報パスをコピーして入力し、Windows の ACL または Unix の `chmod 600` で資格情報を保護します。別々のファイルにトークンだけを書き込み、`node --env-file=.env dist/src/main.js` を実行します。[systemd の LoadCredential](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#LoadCredential=)

## 設定変更、停止、更新

- プロジェクト追加は `projects.json` の `projects` に、一意の ID、所有者、リポジトリ名、利用者、専用 GitHub チャンネル、必要なら専用 AI ログチャンネルを設定します。メンバーは `people` に登録した本人だけを選び、GitHub でもそのリポジトリの閲覧権限を付与します。既存プロジェクトの ID とリポジトリの組み合わせは維持してください。
- 新しいプロジェクトを選択済みリポジトリに追加した読み取りトークンで、候補設定の `config:check` と preflight を実行します。設定を配置して melo だけを再起動し、メンバーと非メンバーの `list_projects` と `get_shared_context` を確認します。初回同期は記録の比較基準を作り、過去の GitHub イベントの投稿を抑制します。
- 無効化は `enabled` を `false` に変更して反映します。そのプロジェクトの履歴は SQLite に保持されます。設定と既存プロジェクト ID のリポジトリ対応を維持してください。
- 同じ所有者の GitHub リポジトリを改名した場合は、プロジェクト ID を保ち、候補設定の `repo` を新しい名前に変更します。melo は新しい名前で取得したリポジトリ ID と、旧名に対する GitHub API の恒久転送先が一致した場合にだけ既存の記録を引き継ぎます。バックアップと候補設定の preflight を済ませてから反映します。
- 特定のプロジェクトの Discord 配信だけを止めるには、`projects[]` の `discordDeliveryEnabled` を `false` にします。Discord の操作コマンド、GitHub 同期、MCP は引き続き利用できます。ダッシュボードの掲載と通知の新規登録が停止し、既存の保留通知は設定の保持期間内で保留されます。配信を再開する前に、保留分と通知先の閲覧者を確認してください。
- 一時停止は `sudo systemctl stop melo.service`、再開は `sudo systemctl start melo.service` です。`journalctl -u melo.service` と Discord の `/status` で状態を確認します。
- 新版は別ディレクトリでビルド・テストし、`/opt/melo/releases/RELEASE` に root 所有で配置します。`sudo bash deploy/melo-update.sh /usr/bin/node /opt/melo/releases/RELEASE` は新版で preflight を通し、現在の SQLite をバックアップしてからリンクを切り替えます。MCP ソケットと新プロセスの Discord コマンド登録を確認できない場合は旧版のリンクへ戻します。運用チェックではあらためて GitHub 同期と MCP の取得を確認します。
- alpha.1 からの起動時に SQLite は自動でスキーマ2に移行します。alpha.2 と alpha.3 は同じスキーマを使うため、通常のリンク切り戻しに DB の入れ替えは必要ありません。alpha.1 へ戻す場合は現時点の DB を退避し、alpha.1 用のバックアップを使います。スキーマ2を開いた旧版は安全のため起動を停止します。alpha.4 より新しい版への移行は [SQLite の移行](migration.md) を参照してください。
- アンインストールでは `sudo systemctl disable --now melo.service` を実行します。その後 unit を取り外し、`sudo systemctl daemon-reload` を実行します。専用 SSH 鍵とアプリの資格情報を失効し、不要になったコードやアカウントは管理者が確認して整理します。SQLite やバックアップを削除する場合は別途承認を得ます。

## バックアップと復元

SQLite のオンラインバックアップを使って書き込み中の整合性を維持します。バックアップ先はローカルの保護されたディレクトリを使い、所有者だけにアクセスを許可します。

```sh
sudo install -d -m 0700 -o melo -g melo-bridge /var/backups/melo
sudo install -d -m 0755 /opt/melo/bin
sudo install -m 0755 deploy/melo-backup.sh /opt/melo/bin/melo-backup
sudo install -m 0644 deploy/systemd/melo-backup.service deploy/systemd/melo-backup.timer /etc/systemd/system/
sudo systemd-analyze verify /etc/systemd/system/melo-backup.service /etc/systemd/system/melo-backup.timer
sudo systemctl daemon-reload
sudo systemctl start melo-backup.service
sudo systemctl enable --now melo-backup.timer
systemctl list-timers melo-backup.timer
```

タイマーは毎日 JST 03:30 頃に実行し、検証を通ったファイルだけを `melo-auto-*.sqlite` として公開します。自動バックアップの保持は14日で、手動バックアップは別名で保存します。専用 Node.js を使うサーバーではバックアップ unit の `ExecStart` にも同じ Node.js パスを設定してください。

```sh
sudo install -d -m 0700 -o melo -g melo-bridge /var/backups/melo
sudo -u melo env MELO_DB=/var/lib/melo/melo.sqlite /usr/bin/node /opt/melo/current/dist/src/admin.js backup "/var/backups/melo/melo-$(date -u +%Y%m%dT%H%M%SZ).sqlite"
sudo -u melo /usr/bin/node /opt/melo/current/dist/src/admin.js integrity /var/backups/melo/SELECTED.sqlite
```

復元時はサービスを停止します。作業ディレクトリを作成し、既存の `melo.sqlite`、存在する場合は `melo.sqlite-wal` と `melo.sqlite-shm` も一緒に退避します。整合性検査を通過したバックアップを `sudo install -o melo -g melo-bridge -m 0600 /var/backups/melo/SELECTED.sqlite /var/lib/melo/melo.sqlite` で配置します。再起動後に引き継ぎ ID、Outbox、同期時刻を確認します。古いバックアップからの復元では、バックアップ後に送信済みの通知が再送される場合があります。

設定や資格情報のバックアップは SQLite と別に保護します。SQLite は行を削除した領域を再利用します。ディスクに返す必要がある場合はバックアップ後、メンテナンス時間に DB を停止して SQLite の `VACUUM` を実行してください。

## 稼働確認と自動復旧

melo は1分ごとに、時刻、Discord の接続状態、メモリ使用量、各処理が最後に成功した時刻を SQLite に記録します。次のコマンドは結果を JSON で表示します。DB は読み取り専用で開きます。

```sh
sudo -u melo env MELO_DB=/var/lib/melo/melo.sqlite /usr/bin/node /opt/melo/current/dist/src/admin.js health
```

| 終了コード | `status` | 意味 |
| --- | --- | --- |
| 0 | `healthy` | 正常 |
| 2 | `degraded` | `problems` に `discord`、`github`、`delivery`（1時間以上の未送信）、`disk`（空き500 MB 未満）、`schema` のいずれかがある。再起動では直らないため、原因を確認する |
| 3 | `not_responding` | 3分以上記録がない。停止中か、処理が止まっている |

クラッシュした場合は systemd が再起動します。プロセスが残ったまま応答しない場合に備え、任意でタイマーを導入できます。5分ごとに確認し、90秒の間隔をあけて2回続けて終了コード3になったときだけ melo を再起動します。手動で停止したサービスは起動しません。

```sh
sudo install -m 0755 deploy/melo-health.sh /opt/melo/bin/melo-health
sudo install -m 0644 deploy/systemd/melo-health.service deploy/systemd/melo-health.timer /etc/systemd/system/
sudo systemd-analyze verify /etc/systemd/system/melo-health.service /etc/systemd/system/melo-health.timer
sudo systemctl daemon-reload
sudo systemctl enable --now melo-health.timer
```

スクリプトの分岐は代役のコマンドで確認しました。systemd のある Linux 実機では未検証です。

## ログと負荷

`npm run benchmark` は、生成したデータで検索や競合検出の応答時間を測ります。本番の DB は使いません。開発機での結果は [開発状況](development-status.md) にあります。

melo の JSON ログは journald に出力されます。melo 専用の上限を設定する場合は、`melo-logging.conf` を `/etc/systemd/system/melo.service.d/logging.conf` に、`journald-melo.conf` を `/etc/systemd/journald@melo.conf.d/limits.conf` に設置します。`systemctl daemon-reload` の後で melo を再起動し、`journalctl --namespace=melo -u melo.service` で確認します。既存のホスト全体のログ設定はそのまま利用できます。

アイドル時の負荷は起動・初回同期後の10分間を目安に測ります。`systemctl show melo.service -p MainPID -p MemoryCurrent -p CPUUsageNSec` の CPU 差分を経過ナノ秒で割って100を掛け、1 CPU コアを100%とする割合を求めます。`ps -o rss= -p PID` の RSS は KiB です。SSH ブリッジを接続した状態ではその Node.js プロセスの RSS も別途足します。合計 RSS の目標は150 MB、初版の目安は300 MB 以下、アイドル CPU の目標は1%未満です。測定時は機種、OS、Node.js の版、同期頻度、接続ユーザー数を記録します。
