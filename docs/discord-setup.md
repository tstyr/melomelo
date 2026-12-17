# Discord の設定

Midnight Atelier の既存チャンネルを使います。lemo 側の割り当てが確定したら、Discord の開発者モードでコピーした ID を設定ファイルに転記します。チャンネル名は変更しても ID が同じなら動作します。

| 設定 | 既存の場所 |
|---|---|
| `guildId` | Midnight Atelier |
| `discordBotId` | Developer Portal で確認した melo 専用 Bot のユーザー ID |
| `discordAllowAdministrator` | melo 専用 Bot の Administrator を明示的に許可する場合のみ `true`。既定は `false` |
| `commandChannelIds` | Melo → bot |
| `dashboardChannelId` | Melo → dashboard |
| `aiLogChannelId` | Melo → ai-log |
| 各 `githubChannelId` | DesktopExtension → github、Melomelo → github |
| `people[].discordId` | 2人の Discord ユーザー ID |

1. Discord Developer Portal で melo 専用アプリを作成します。Bot トークンは新しく発行し、[Linux の保護されたファイル](deployment.md) に入力します。
2. Guild Install の `bot` と `applications.commands` を使い、許可された Guild に招待します。閲覧、メッセージ送信、埋め込みリンク、履歴の閲覧を指定チャンネルで許可します。管理者権限と特権 Intent は無効にします。アプリのコマンドを利用できる権限も確認します。
3. 投稿先の各テキストチャンネルでは `@everyone` に「チャンネルを見る」を拒否し、melo と個々の許可されたユーザー ID にだけ閲覧を許可します。ロール単位で閲覧を許可している場合は melo が配信を保留します。Guild 所有者は閲覧者に含まれます。管理者権限を持つ既存ロールは、所属者全員のリポジトリ権限を確認したうえで ID を `trustedDiscordAdminRoleIds` に設定します。
4. 作業記録の閲覧者がプロジェクトごとに異なる場合は、プロジェクトの `aiLogChannelId` に専用の既存チャンネル ID を指定します。共通ダッシュボードでは全閲覧者が許可されたプロジェクトを掲載します。カテゴリや権限が想定と異なる場合はサーバー管理者と確認します。
5. [読み取り専用の事前検査](deployment.md#インストール) を実行して専用 Bot と許可された投稿先を確認します。許可済みの検証先で起動し、Bot のコマンド登録を待ちます。`/help`、`/status`、`/project list`、`/memory context` を実行し、対象外のチャンネルで拒否されることを確認します。

既存の melo Bot に Administrator を残す場合、正しい `discordBotId` と `discordAllowAdministrator: true` を指定するとコマンド登録を進められます。ダッシュボードや通知先には同じ閲覧者チェックが適用されます。Bot の専用管理ロールと、人間が所属する管理者ロールは区別されます。

Bot は Lounge や通常の議論を処理しません。Bot 専用アプリの Guild コマンドは melo の起動設定から登録します。[Discord アプリの設置手順](https://docs.discord.com/developers/quick-start/getting-started) · [Discord の権限](https://docs.discord.com/developers/topics/permissions)
