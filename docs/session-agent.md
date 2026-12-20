# セッション共有とローカルエージェント

Codex や Claude Code の作業状況を、同じプロジェクトのメンバーと共有する仕組みです。共有は任意で、リポジトリごとに利用者が選びます。

## 構成

```text
AI クライアント ─フック→ melo-agent hook ─小さなローカル記録→ melo-agent run ─SSH/MCP→ melo
                         (すぐ終了)                          (1 台に 1 つ)     sync_session
```

- `melo-agent hook` はフックの入力を読み、端末内に観測結果だけを書いて終了します。ネットワークも Git も使いません。
- `melo-agent run` はフックから自動で起動し、Git の差分を調べて報告します。対象のセッションがなくなると約 1 分で終了します。常駐サービスや OS の自動起動は登録しません。
- melo への接続には、melo Connect が検証した SSH プロファイルと専用鍵をそのまま使います。

## 導入

先に melo Connect でチームへの接続を済ませます。共有とフックの登録は別の操作です。

```powershell
melo-agent share --repo C:\work\app --workspace "チーム名" --project app
melo-agent hooks install --client claude --scope project --repo C:\work\app
melo-agent status
```

| 範囲 | Claude Code | Codex |
| --- | --- | --- |
| `--scope project` | `.claude/settings.local.json` | `.codex/hooks.json` |
| `--scope user` | `~/.claude/settings.json` | `~/.codex/hooks.json` |

`CLAUDE_CONFIG_DIR` と `CODEX_HOME` があれば従います。範囲は必ず指定が必要で、melo は自動で選びません。`--scope user` で登録しても、`share` したリポジトリ以外の作業は記録しません。

登録時は既存のフックと設定を残し、変更前のファイルを端末内に控えます。読み取れない設定ファイルは変更しません。取り消しは `hooks remove` と `unshare` です。

- Codex はフックを利用者が確認するまで実行しません。登録後に Codex で `/hooks` を開き、内容を確認して信頼してください。プロジェクト内の設定は、信頼済みのプロジェクトでだけ読み込まれます。
- Codex のフックはシェル経由で動くため、`melo-agent` は空白を含まない場所に置いてください。
- Claude Code は、フォルダを信頼するまでフックを実行しません。

## 使うフック

[Claude Code の公式仕様](https://code.claude.com/docs/en/hooks)と[Codex の公式仕様](https://learn.chatgpt.com/docs/hooks)にあるイベントだけを使います。

| イベント | 記録 |
| --- | --- |
| `SessionStart` | 開始または再開。`compact` は無視 |
| `UserPromptSubmit` | 処理中 |
| `PostToolUse` | 活動。テスト実行なら種類と結果 |
| `PostToolUseFailure`（Claude Code のみ） | 活動。テストの失敗 |
| `Stop` | 応答の終わり。作業の完了とは扱わない |
| `SessionEnd` | クライアントの終了 |

`Interrupt` は対応する版が限られるため使いません。中断した直後は、次の `Stop` まで処理中に見えることがあります。

## 共有する内容

| 共有する | 共有しない |
| --- | --- |
| クライアント名、ブランチ、コミット | 会話、入力した文章、会話記録の場所 |
| 変更ファイルの相対パス、行番号、関数名 | ファイルの中身、差分の本文 |
| テストの種類（`npm test` など）と成否 | 実行したコマンドの全文、出力 |
| 開始と最終活動の時刻 | 環境変数、認証情報、クライアント側のセッション ID |

テストの成否は、コマンドがテスト実行だけで終了状態を確認できた場合に限って記録します。`npm test | tail` のように別の処理が続く場合、バックグラウンド実行、Codex での実行は `unknown` です。

## 状態

| 状態 | 条件 |
| --- | --- |
| `active` | 処理中、または最近の活動がある |
| `idle` | 15 分以上活動がなく、処理中でもない |
| `blocked` | 停止要因が報告されている |
| `disconnected` | 信号が途絶えた、またはクライアントが終了した |
| `completed` | 完了が報告された、または終了後に対応する作業が `finish_work` で完了した |

信号が途絶えただけでは `completed` になりません。長いコマンドの実行中は `active` のままです。クライアントのプロセスが消えた場合は `disconnected` として報告します。

## 通信と再同期

- 変化があれば 20〜60 秒、なければ 2 分ごとに報告します。15 分以上活動がないと 10 分ごとに落とします。
- 変更ファイルの一覧は、変わったときだけ送ります。1 件の報告は 90 KB 以下で、超える場合は行番号、ファイル名の順に省いて件数だけを残します。
- 接続できない間は、セッションごとに最新の状態だけを端末に残します。15 秒から最大 15 分まで間隔を広げて再試行し、復旧後に現在の状態を 1 回送ります。途中の履歴は送りません。
- 報告には増え続ける番号が付きます。再送や順序の入れ替わりで状態が古くなることはありません。
- フックの信号が 4 時間（処理中は 12 時間）ないセッションは終了として報告します。

## MCP ツール

| ツール | 用途 |
| --- | --- |
| `list_sessions` | プロジェクトのセッション一覧。`include_ended` で終了分も含む |
| `get_session` | 変更ファイル、行番号、状態の履歴 |
| `sync_session` | エージェントまたは AI が現在の状態を報告 |

フックを使わないクライアントも `sync_session` を `source: "ai_report"` で呼べます。エージェントが観測した結果とは区別されます。

## 制限

- 関数名の検出は字句をたどる簡易な方法で、TypeScript、JavaScript、C#、Java、Kotlin、Go、Rust、C/C++、Swift、PHP、Python に対応します。ほかの言語はパスと行番号だけを使います。
- 共有の基準は `origin/HEAD`、`origin/main`、`origin/master` の順に探した分岐点です。`git fetch` は実行しません。
- クライアントのプロセス監視は Windows と Linux で動きます。ほかの環境では時間だけで判断します。
- 実際の Codex と Claude Code からフックを呼び出す確認はまだ行っていません。公式仕様の入力形式を使った自動テストと、登録した設定どおりに `melo-agent` を呼ぶ SSH 経由の試験で確認しています。
