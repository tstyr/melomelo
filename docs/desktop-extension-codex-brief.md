# DesktopExtension の Codex に渡す melo 導入指示

melo は、別の開発者・端末・AI セッション間で作業状況、設計判断、引き継ぎを共有する基盤です。DesktopExtension の対象プロジェクト ID は `desktop-extension` です。

## 接続

管理者が案内した SSH／Tailscale 経路と、自分の専用アカウント・SSH 鍵を使います。Windows の melo Connect でワークスペースを登録し、接続診断が成功したら Codex CLI または Claude Code に登録してください。既存の手動設定では MCP 名は `melo` です。melo Connect から登録すると `melo-<ワークスペース固有ID>` になるので、そのセッションに表示されているサーバー名を使います。`list_projects` に `desktop-extension` があることを確認してください。

## AGENTS.md と CLAUDE.md の共通運用

現行の [AGENTS.md](https://github.com/tstyr/DesktopExtension/blob/b7801e635702e1b4397c4ba9977c6e5ba22d657c/AGENTS.md) と [引き継ぎ手順](https://github.com/tstyr/DesktopExtension/blob/b7801e635702e1b4397c4ba9977c6e5ba22d657c/docs/melo-handoff.md) を優先します。現行の CLAUDE.md は AGENTS.md を取り込むため、運用ルールを二重に書きません。変更案が必要なら DesktopExtension の担当セッションが独立した PR で扱います。

1. 作業開始時は GitHub の最新ブランチ・Issue・PRを読み、`get_shared_context` と `list_active_work` で現在の設計と担当範囲を照合します。`search_memory`、`get_memory`、`list_handoffs`、`get_handoff` で必要な記録だけを取得します。
2. `start_work` に Issue、作業ブランチ、担当する相対パスを指定し、重複警告を確認します。重複した場合は先行作業者と調整してください。
3. 作業中は `report_progress`、`report_blocker`、`save_memory` を使います。設計判断は理由、確認した結果は環境、記録には関連する Issue・PR・コミットを付けます。記録の更新は `revise_memory` と `expected_revision` を使い、会話全文や秘密情報を含めません。
4. 実装を終えたら `save_handoff` に変更点・検証・残件・次回作業をまとめ、必要な `checkpoint` を作り、`finish_work` を実行します。
5. melo に接続できない場合も GitHub の既存手順で作業を続け、Issue または PR に引き継ぎを残します。melo 上の保存は成功が確認できた場合だけ報告してください。

2026-12-17 JST の初期データは GitHub main `b7801e6` と [Windows Release CI](https://github.com/tstyr/DesktopExtension/actions/runs/50072382697) を基にしています。最新の GitHub 情報に更新があれば、版・出典・実機検証の範囲を確認してください。
