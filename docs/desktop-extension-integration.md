# DesktopExtension 向け melo 連携テンプレート

以下は各ファイルへの追記案です。melo の MCP プロジェクト ID は `desktop-extension` です。

## 初期 Shared Memory

[初期データ](desktop-extension-memory.json) には GitHub main のコミット、Actions、既存 Issue・PR を根拠として記録しています。過去版の性能測定には版と条件を明記しています。登録前に現在の Issue・PR と照合し、MCP で `desktop-extension` の閲覧が確認できてから実行してください。

```sh
npm run build
node scripts/import-memory.mjs docs/desktop-extension-memory.json
node scripts/import-memory.mjs docs/desktop-extension-memory.json --apply melo-atelier
```

最後のコマンドは SSH の接続別名を使用し、指定プロジェクトを取得できる場合に melo の `save_memory` を呼び出します。同じ版を再実行すると既存の項目を確認し、変更が必要なときは `revise_memory` で既存の記録を版更新します。DesktopExtension の共同開発ルールは同リポジトリの [PR #10](https://github.com/tstyr/DesktopExtension/pull/10) の変更を先に確認し、追記が必要なら承認済みの独立 PR にまとめます。

## CONTRIBUTING.md への追記

```markdown
### melo で作業状況を共有する

DesktopExtension の Issue、ブランチ、レビュー、テストは既存の GitHub 開発手順に従います。melo に接続できる場合は、プロジェクト `desktop-extension` を選び、作業前に共有コンテキストと進行中作業を確認してください。作業開始、重要な進捗、終了時の検証結果と引き継ぎを melo で担当者間に共有できます。

接続設定は管理者から受け取り、Codex または Claude Code に自分専用の SSH 接続をローカル STDIO の MCP として登録してください。melo が停止中、未設定、または認可エラーの場合は GitHub の Issue と PR で通常どおり作業し、作業状況や検証結果を共有してください。
```

## AGENTS.md と CLAUDE.md への追記

以下を両方に追記できます。

```markdown
### DesktopExtension の melo 運用

作業開始時に melo のツールが利用可能な場合は、`list_projects` で `desktop-extension` へのアクセスを確認する。共有コンテキストの取得に成功した場合だけ、以下の melo ワークフローを使用する。

1. GitHub のコード、Issue、PR、作業ブランチの最新状態を確認する。`get_shared_context` で最新の確定仕様、設計判断、引き継ぎを確認し、GitHub の情報と照合する。追加情報が必要なら `search_memory` と `get_memory` で対象を絞る。
2. `list_active_work` で Issue、ブランチ、作業範囲の重なりを確認する。重なる場合は担当者と調整する。
3. `start_work` で Issue、ブランチ、作業範囲と使用クライアントを報告し、返された作業 ID を使う。
4. 重要な進捗を `report_progress` に記録する。確定した設計判断は理由と Issue・PR または作業 ID を添え、`save_memory` の `design_decision` に保存する。
5. 終了時にビルド・テストを行い、`save_handoff` で変更箇所、検証結果、既知の問題、次の作業、ブランチ・コミット・PR を記録する。再開情報を `save_memory` の `checkpoint` に保存し、`finish_work` で終了を報告する。

接続や認可に失敗した場合は、既存の GitHub 手順で開発を続け、作業状況と引き継ぎを Issue または PR に記録する。melo への保存が失敗した場合はその旨を作業報告に記載する。書き込みを再送する場合は同じ `request_id` を使う。トークン、秘密鍵、個人情報を作業記録に含めない。
```
