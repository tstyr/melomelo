# melo v0.1.0-alpha.4

melo は Discord と GitHub をつなぎ、チームの作業状況、引き継ぎ、共有メモリを管理する Bot です。Discord サーバー、チャンネル、GitHub リポジトリは設定で指定します。Discord と Codex・Claude Code の MCP は、同じ Linux 上の SQLite を参照します。

melo Connect は Windows 上で SSH 鍵、参加申請、ローカル AI クライアントの登録を案内するセットアップアプリです。接続先やプロジェクトはワークスペースごとに指定します。[日本語セットアップ](connect/README.ja.md) · [English setup](connect/README.md)

## ローカルでビルド・テスト

Node.js 24 LTS（24.13.0 以上の 24.x）と npm を用意します。SQLite は Node.js の組み込みモジュールを使用します。

```sh
npm ci
npm test
npm run config:check -- config/projects.example.json
```

テストはローカルのフィクスチャと実際の SQLite・MCP SDK で実行でき、Discord や GitHub の資格情報は不要です。Windows PowerShell で npm のスクリプト実行が制限されている場合は `npm.cmd` を使います。利用可能な Node.js の系統は公式表で確認できます。[Node.js のリリース一覧](https://nodejs.org/en/about/previous-releases)

## 導入順序

1. [Discord のアプリ登録・チャンネル確認](docs/discord-setup.md) と [GitHub の読み取り資格情報](docs/github-setup.md) を準備します。
2. [Linux 導入・更新・復旧手順](docs/deployment.md) に沿って設定と資格情報を配置します。初回は投稿が認められた検証先を指定します。
3. [MCP のサーバー側設定](docs/mcp-setup.md) で2人の個別資格情報を発行し、[友人向けセットアップ](docs/friend-setup.md) を共有します。
4. [共有メモリの使い方](docs/shared-memory.md)、[共同開発の運用](docs/ai-workflow.md)、[受け入れ確認](docs/testing.md) を参照してください。
5. [Tailscale 接続と権限の確認](docs/tailscale.md)、[DesktopExtension の導入](docs/desktop-extension-integration.md)、[本番の受け入れとブランチ移行計画](docs/production-rollout.md) を参照してください。

設計と既知の制約は [アーキテクチャ](docs/architecture.md)、閲覧権限と資格情報は [セキュリティ](docs/security.md)、作業状況の自動共有は [セッション共有とローカルエージェント](docs/session-agent.md)、DB の移行は [SQLite の移行](docs/migration.md)、競合の検出とタスクは [共同作業の機能](docs/collaboration.md)、起動や同期の切り分けは [トラブルシューティング](docs/troubleshooting.md) を参照してください。
