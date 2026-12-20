# melo

melo は、別々の PC で動く Codex と Claude Code、そして開発者同士が、仕様・作業状況・判断・引き継ぎを共有するための基盤です。自分たちの Linux サーバーで動かし、Discord、GitHub、MCP から同じ記録を使います。データは SQLite に保存し、有料の外部サービスは必要ありません。

最新の版は試験公開の [0.1.0-alpha.5](https://github.com/tstyr/melomelo/releases/tag/v0.1.0-alpha.5) です。各機能の検証状況は [開発状況](docs/development-status.md) にあります。

## できること

| 機能 | 内容 |
| --- | --- |
| 作業と引き継ぎ | 担当、Issue、ブランチ、範囲を登録し、重複を警告します。引き継ぎの下書きも作れます。[運用例](docs/ai-workflow.md) |
| 共有メモリ | 仕様や設計判断を版管理し、作業に関連する記録だけを AI に渡します。[仕様](docs/shared-memory.md) |
| セッション共有 | Codex・Claude Code の作業状況を、選んだリポジトリだけで共有します。会話やファイルの中身は送りません。[仕様](docs/session-agent.md) |
| 競合の検出 | 実際の Git の変更から、行・関数・依存関係・移行ファイルの重なりを知らせます。変更は加えません。[仕様](docs/collaboration.md) |
| タスクと依頼 | 依存関係のあるタスクと、質問・レビュー・引き渡しの依頼を扱います。[仕様](docs/collaboration.md) |
| GitHub と Discord | Issue・PR・レビュー・CI・リリースを読み取り、Discord に通知とダッシュボードを表示します。GitHub へは書き込みません。[GitHub](docs/github-setup.md) · [Discord](docs/discord-setup.md) |
| melo Connect | Windows で SSH 接続、AI クライアントの登録、チームの状況確認を行うアプリです。[日本語](connect/README.ja.md) · [English](connect/README.md) |

## ビルドとテスト

Node.js 24 LTS（24.13.0 以上の 24.x）と npm を用意します。Discord や GitHub の資格情報は不要です。

```sh
npm ci
npm test
npm run config:check -- config/projects.example.json
```

Windows PowerShell で npm のスクリプト実行が制限されている場合は `npm.cmd` を使います。melo Connect のビルドには .NET 10 SDK が必要です。[ビルド手順](connect/README.ja.md)

## 導入

1. [Discord のアプリとチャンネル](docs/discord-setup.md)、[GitHub の読み取り資格情報](docs/github-setup.md) を準備します。
2. [Linux への導入](docs/deployment.md) に沿って設定と資格情報を配置します。alpha.4 以前から更新する場合は、先に [SQLite の移行](docs/migration.md) を読んでください。通常の更新スクリプトは使えません。
3. [MCP のサーバー側設定](docs/mcp-setup.md) で利用者ごとの資格情報を発行し、[参加者向けの案内](docs/friend-setup.md) を共有します。
4. [受け入れ確認](docs/testing.md) を行います。

## 文書

- **仕組み**: [アーキテクチャ](docs/architecture.md) · [MCP ツール一覧](docs/mcp-tools.md) · [権限とデータ](docs/security.md) · [セキュリティ監査の記録](docs/security-audit.md)
- **運用**: [導入・更新・復旧](docs/deployment.md) · [トラブルシューティング](docs/troubleshooting.md) · [Tailscale](docs/tailscale.md) · [本番の受け入れ](docs/production-rollout.md)
- **開発**: [開発状況](docs/development-status.md) · [変更履歴](CHANGELOG.md) · [公開前の残件](docs/oss-readiness.md)

ライセンスは未定です。著作権者が決めるまで、再利用の許諾はありません。
