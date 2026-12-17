# melo v0.1.0-alpha.1

melo は Discord と GitHub をつなぎ、2人の開発者が作業状況と引き継ぎを共有するための Bot です。Midnight Atelier の既存チャンネルを ID で指定します。Discord の操作と Codex・Claude Code の MCP は、同じ Linux 上の SQLite を参照します。必要な外部接続は Discord、GitHub、既存の SSH 経路です。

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
3. [Codex と Claude Code の MCP 設定](docs/mcp-setup.md) で2人の資格情報を発行し、既存の SSH 経路から接続します。
4. [共同開発の運用](docs/ai-workflow.md) と [受け入れ確認](docs/testing.md) を実施します。

設計と既知の制約は [アーキテクチャ](docs/architecture.md)、閲覧権限と資格情報は [セキュリティ](docs/security.md)、起動や同期の切り分けは [トラブルシューティング](docs/troubleshooting.md) を参照してください。
