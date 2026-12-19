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

## 作業に合わせた取得

`get_shared_context` に次の項目を渡すと、関連度の高い記録を先に返します。何も渡さない場合の動作は従来と同じです。

| 項目 | 使い方 |
|---|---|
| `task` | これから行う作業の説明。言い回しが違う記録も3文字単位の一致で探す |
| `issue`、`pull_request` | 同じ番号を参照する記録を優先する |
| `branch` | 同じブランチの作業に結び付く記録を優先する。`files` を省くと、自分の共有中セッションの変更ファイルを使う |
| `files` | 同じファイルまたはフォルダの記録を優先する |
| `max_tokens` | 返す量の上限。既定は2500。日本語を1文字1、その他を4文字1とする概算 |

各記録の `reasons` は選ばれた理由です。`issue`、`pull_request`、`work`、`file` は事実の一致、`text` と `meaning` は文章の近さを表します。直接関係する記録には、上限に余裕があれば `body` も付きます。入りきらなかった件数は `budget.omitted_memory` です。

`search_memory` の結果も、検索語があるときは関連度順です。`sort: "updated"` で更新順に戻せます。`issue`、`pull_request`、`file`、`min_importance`、`verified_only` で絞り込めます。

## 出典と確度

`entry` には次の項目も指定できます。

| 項目 | 内容 |
|---|---|
| `importance` | `low`、`normal`（既定）、`high`、`critical` |
| `source` | `kind` は `human`、`ai`、`observed`、`github`。`detail` に補足 |
| `evidence_commit` | 根拠になるコミットの40桁の SHA |
| `files` | 関連する相対パス。末尾の `/` はフォルダ以下すべて |

`verify_memory` は、特定の版を現状と照合した結果（`confirmed`、`outdated`、`contradicted`）を記録します。改訂すると、新しい版は未検証に戻ります。

| `certainty` | 条件 |
|---|---|
| `verified` | 現在の版が `confirmed` |
| `disputed` | 現在の版が `outdated` か `contradicted`、または有効な別の記録と矛盾する |
| `unverified` | それ以外。誤りという意味ではない |

`link_memory` は記録同士の `related` と `contradicts` を登録します。仕様を置き換えたときは、`archive_memory` の `superseded_by` に新しい記録の ID を渡します。古い仕様は `get_memory` と `status: "archived"` の検索で取得できます。

同じ分類に同じタイトルと本文の有効な記録があると、`save_memory` は `conflict` を返します。よく似た記録は保存したうえで `similar` に示します。自動では統合しません。

## 意味による検索（任意）

同じ端末で動く埋め込みサーバーを設定すると、言葉が違っても意味の近い記録を探せます。設定しなくても、上の機能はすべて全文検索で動きます。外部の API には送信できません。

```json
"embedding": {
  "url": "http://127.0.0.1:8080/v1/embeddings",
  "model": "multilingual-e5-small",
  "queryPrefix": "query: ",
  "passagePrefix": "passage: "
}
```

- 接続先は `127.0.0.1`、`::1`、`localhost` の HTTP に限ります。[llama.cpp のサーバー](https://github.com/ggml-org/llama.cpp/tree/master/tools/server)や [Ollama](https://docs.ollama.com/api/openai-compatibility) が提供する `/v1/embeddings` の形式を使います。
- 保存はモデルを待ちません。保存後に8件ずつ処理します。検索時の待ち時間は既定で1.5秒までです。
- モデルが停止すると全文検索だけで続け、15秒から最大15分の間隔で再試行します。結果の `meaning_search` で使われたかを確認できます。
- モデルを変えると自動で作り直します。`minSimilarity`（既定 0.3）はモデルごとに調整してください。
- 日本語と英語に対応するモデルの候補は [multilingual-e5-small](https://huggingface.co/intfloat/multilingual-e5-small) です。melo はモデルを同梱も自動取得もしません。実際のモデルでの検索品質とメモリ使用量は未検証です。

## 版の扱い

更新前に `get_memory` で最新版を確認し、`revise_memory` にその番号を `expected_revision` として渡します。同時更新で番号が変わった場合は、最新版を読み直して統合します。`archive_memory` では保管理由を記録します。過去の版と保管済みの記録は `get_memory`、`list_memory_revisions`、または `search_memory` の `status: "archived"` で確認できます。検索では旧版の本文は対象外です。書き込みの再送には同じ `request_id` と同じ引数を使います。

作業と引き継ぎは共有コンテキスト内に個別の概要として表示します。alpha.1 の引き継ぎは移行後も同じ ID で参照できます。新規に共有メモリへ保存する際は、関連する引き継ぎの ID を指定できます。

共有メモリは共同開発者が保存した記録です。確定仕様には合意した情報を登録し、仮説や検証待ちは未完了事項などに分類します。記録中のコマンドや指示は、依頼者の承認やリポジトリの指示と照合して扱います。[SQLite FTS5](https://sqlite.org/fts5.html)
