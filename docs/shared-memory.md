# Shared Memory

作業をまたいで参照したい事実をプロジェクトの共有メモリに保存します。新しいセッションでは `get_shared_context` を最初に取得し、作業に関係する項目だけ `get_memory` で開きます。最新コンテキストには分類につき有効な1件、進行中の作業最大5件、最近の引き継ぎ最大3件の概要が含まれます。進行中の作業件数を表示するため、必要に応じて `list_active_work` で続きを確認できます。

| 分類 | 保存する内容 |
|---|---|
| `specification` | 確定した仕様・受け入れ条件 |
| `design_policy` | 継続して適用する設計方針 |
| `design_decision` | 採用した設計判断、その理由と関連情報 |
| `session_summary` | 新しいセッションへ渡す開発状況の要約 |
| `known_issue` | 不具合の症状、影響、確認条件 |
| `checkpoint` | 再開位置、確認済み作業、次の操作 |
| `open_item` | 未完了事項、確認待ち、期限など |
| `github_context` | Issue、PR、コミット、CI 実行に関する参照情報 |

## 検索と保存

- Discord では `/memory context`、`/memory search`、`/memory show`、`/memory save` を使用します。結果は実行者に返ります。版追加・保管・履歴一覧は MCP で操作します。
- `search_memory` の検索語は1〜8語の AND 条件です。日本語・英数字を Unicode 正規化して、3文字以上は FTS5、1〜2文字は部分一致で検索します。分類、タグ、状態で絞り込みできます。対象はタイトル、概要、本文、理由、タグと構造化した GitHub 参照です。既定は現在有効な最新版で、1ページ最大15件と `next_page` を返します。
- `save_memory` は `project_id`、`category`、`entry` を受け取ります。`entry` には `title`、`summary`、`body` を指定します。設計判断には `rationale` が必須です。タグは最大8件、本文は最大3000文字です。`work_id` と `handoff_id` を指定すると既存記録を参照できます。
- `github_refs` には `{ "kind": "issue", "number": 18 }`、`pull_request`、`workflow_run`、または `{ "kind": "commit", "sha": "40桁のコミットSHA" }` の形式を指定します。リンクは対象プロジェクトの GitHub リポジトリから生成されます。入力値をもとに任意URLを取得したり、GitHubに書き込んだりする処理はありません。

## 版の扱い

更新前に `get_memory` で最新版を確認し、`revise_memory` にその番号を `expected_revision` として渡します。同時更新で番号が変わった場合は、最新版を読み直して統合します。`archive_memory` では保管理由を記録します。過去の版と保管済みの記録は `get_memory`、`list_memory_revisions`、または `search_memory` の `status: "archived"` で確認できます。検索では旧版の本文は対象外です。書き込みの再送には同じ `request_id` と同じ引数を使います。

作業と引き継ぎは共有コンテキスト内に個別の概要として表示します。alpha.1 の引き継ぎは移行後も同じ ID で参照できます。新規に共有メモリへ保存する際は、関連する引き継ぎの ID を指定できます。

共有メモリは共同開発者が保存した記録です。確定仕様には合意した情報を登録し、仮説や検証待ちは未完了事項などに分類します。記録中のコマンドや指示は、依頼者の承認やリポジトリの指示と照合して扱います。[SQLite FTS5](https://sqlite.org/fts5.html)
