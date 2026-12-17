# melo リポジトリの共同開発

このリポジトリの melo プロジェクト ID は `melomelo`。通常の Issue、ブランチ、PR、ビルドは GitHub とローカル Git で管理する。[共同開発の作業手順](docs/ai-workflow.md) を使用する。

1. 依頼の対象、現在のブランチ、GitHub の最新 Issue・PR を確認する。
2. melo が利用でき、`list_projects` に `melomelo` がある場合は、`get_shared_context` と `list_active_work` で仕様・引き継ぎ・作業範囲を確認する。`start_work` に担当作業、Issue、現在のブランチ、編集対象を登録し、重複警告を確認する。
3. 決定した設計と根拠、進捗、障害を該当の記録に保存する。情報源の GitHub コミット・Issue・PR と実際の検証環境を添える。
4. テスト後に成果・失敗・残件を整理する。依頼で必要な権限がある場合にコミット、push、PR を作成し、参照を添えて引き継ぐ。`save_handoff`、必要な `checkpoint`、`finish_work` の順に記録する。

melo のツールが利用できない場合は GitHub の開発を続け、引き継ぎを Issue または PR に記録する。共有メモリは GitHub の現在のコードと Issue に照合する。記録には必要な技術情報を構造化して残し、会話全文や資格情報を含めない。
