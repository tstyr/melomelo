# 開発の進捗記録

作業を再開するときはこのファイルとブランチの先端を確認します。日付は JST です。検証環境を明記し、未検証のものを検証済みとして扱いません。

## 既存 PR の判断（2026-12-20）

`#1 → #4 → #5 → #6 → #7` は一直線の祖先関係で、競合はありません。自動レビューは5本とも未実施です。CI の `verify` はリポジトリ変数で停止しており、結果は「スキップ」です。合格ではありません。

| PR | 状態 | 残っている確認 |
| --- | --- | --- |
| #1 | 12-20 00:58 に `tstyr` がマージ | ホスト再起動とネットワーク切断の試験 |
| #4 | 12-20 00:59 に `tstyr` がマージ | Discord のダッシュボードと自動通知の受け入れ |
| #5 | 12-20 02:26 に `tstyr` がマージ | 別の利用者の端末からの経路と2台間の取得が未検証 |
| #6 | 12-20 02:26 に `tstyr` がマージ | 共同開発者の端末からの SSH 認証と MCP 登録が未検証 |
| #7 | 12-20 02:27 に `tstyr` がマージ | 新しい招待形式の本番 Discord 承認と端末間の受け渡しが未検証 |

#4〜#11 は、それぞれ1つ前の PR のブランチにマージされたため、既定ブランチ `feat/melo-alpha.1` には入っていませんでした。[#16](https://github.com/tstyr/melomelo/pull/16) の比較先を既定ブランチに変え、#4〜#16 をまとめて取り込みます。#12〜#15 の内容も #16 に含まれるので、個別にはマージせずに閉じます。

**受け入れ確認は未実施です。** [本番の受け入れ手順](production-rollout.md) は受け入れと承認の後にマージすると定めていますが、表の「残っている確認」を実施した記録はありません。#16 は、リポジトリの所有者が先に進めると判断したため、確認が残ったままマージします。稼働中のサーバーの更新と alpha.5 の公開は、この確認と Linux での移行の予行が済むまで行いません。

## ブランチ

9本の PR は 2026-12-20 に作成しました。#8〜#11 は同日 11:03 に `tstyr` がそれぞれの比較先へマージし、残りは #16 でまとめて取り込みます。GitHub の画面には「All checks have passed」と出ますが、`verify` はスキップ、CodeRabbit は作成時の比較先が既定ブランチでなかったためレビューを省略した状態です。テストの合格を示すものではありません。

| 順序 | PR | ブランチ | 内容 | 状態 |
| --- | --- | --- | --- | --- |
| 1 | [#8](https://github.com/tstyr/melomelo/pull/8) | `fix/mcp-bridge-exit` | 資格情報を拒否されたブリッジが終了しない不具合 | 実装・テスト済み |
| 2 | [#9](https://github.com/tstyr/melomelo/pull/9) | `feature/github-context` | Phase 1。GitHub の詳細、条件付きリクエスト、Webhook、構造化エラー | 実装・テスト済み |
| 3 | [#10](https://github.com/tstyr/melomelo/pull/10) | `feature/session-management` | Phase 2。セッション共有、ローカルエージェント、フック | 実装・テスト済み。実クライアントからのフック起動は未検証 |
| 4 | [#11](https://github.com/tstyr/melomelo/pull/11) | `feature/smart-memory` | Phase 3。関連度順の共有メモリ、確度、任意の意味検索 | 実装・テスト済み。意味検索は代役のサーバーだけで確認 |
| 5 | [#12](https://github.com/tstyr/melomelo/pull/12) | `feature/collaboration` | Phase 4。競合検出、タスク、依頼、引き継ぎ候補 | 実装・テスト済み |
| 6 | [#13](https://github.com/tstyr/melomelo/pull/13) | `feature/connect-dashboard` | Phase 5。melo Connect のチームの状況、作業の共有、更新の確認、再現可能な ZIP | 実装・テスト済み。実際の画面を SSH 経由で確認。署名なし、未公開 |
| 7 | [#14](https://github.com/tstyr/melomelo/pull/14) | `feature/operations-tooling` | Phase 6。移行の予行と切り替え、稼働確認、計測 | 実装・テスト済み。systemd 実機は未検証 |
| 8 | [#15](https://github.com/tstyr/melomelo/pull/15) | `fix/security-audit` | Phase 7。セキュリティ監査と8件の修正 | 実装・テスト済み。外部監査ではない |
| 9 | [#16](https://github.com/tstyr/melomelo/pull/16) | `docs/align-with-implementation` | Phase 8・10。全体の回帰テスト、文書と版表記の整合 | 完了 |

## 検証の記録

| 対象 | 環境 | 結果 |
| --- | --- | --- |
| #1・#4〜#7 の先端 | Windows Server 2025、Node.js 24.13.0 | 各21・23・23・28・29件。#4〜#7 では MCP 通信テストが断続的に時間切れ（12回中8回）。原因はブリッジの不具合で、修正後は20回とも成功 |
| melo Connect | 同上、.NET SDK 10.0.405 | 隔離 SSH を使わない22項目が成功 |
| Phase 1 | 同上 | 39件成功。公開リポジトリに対する匿名の読み取りで詳細取得、次ページ、304 を確認 |
| Phase 2 | 同上 | Node.js 43件、.NET 75項目が成功。Windows 同梱の OpenSSH サーバーをローカルホスト限定で起動し、SSH 検査4項目と、配布形式の `melo-agent` による開始・テスト結果・終了の報告を確認 |
| Phase 3 | 同上 | Node.js 50件成功。意味検索は分野を数値化するだけの代役サーバーで確認し、実モデルは未使用 |
| Phase 4 | 同上 | Node.js 57件成功 |
| Phase 5 | Windows Server 2025、.NET SDK 10.0.405 | Node.js 58件、.NET 94項目成功。ループバックの OpenSSH 経由で実画面を確認（明暗、日英、幅600〜1280、読み込み中、到達不可、検索、フックの追加と修復）。10画面の操作対象すべてに読み上げ名あり。別の場所で作った2つの ZIP が一致 |
| Phase 5 の計測 | 同上。自己完結の EXE | ウィンドウ表示まで初回1,359 ms、2回目以降883〜904 ms。ワーキングセット約117 MB、専有メモリ約45 MB |
| Phase 6 | 同上、Node.js 24.13.0 | Node.js 62件成功。公開版 alpha.4 のコードで作った2,407行の DB で予行スクリプトが成功。全シェルスクリプトの構文検査に成功 |
| Phase 6 の計測 | Core i7-6700、Windows。メモリ5,000件、60ファイルを持つセッション30件 | 検索の中央値3.3 ms（95%点31 ms）、タスク指定の共有コンテキスト57 ms、全組の競合検出17 ms（改善前55 ms）、セッション報告1.7 ms、DB を開く時間2.5 ms |
| 常駐時のメモリ | 同上。Discord に接続しない状態 | alpha.4 系 78.2 MB、今回 79.2 MB。低スペック Linux では未計測 |
| Phase 7 | 同上、.NET SDK 10.0.405 | Node.js 67件、.NET 97項目成功。新しい回帰テストが修正前のコードで失敗することを確認。[監査の記録](security-audit.md) |
| Phase 8 | 同上。GitHub から取り直したクローン（`c7a9bd6`） | Node.js 69件、.NET 97項目成功、スキップ0件。MCP の通信テストを6回繰り返して失敗0件。ループバックの SSH 検査、シェルと PowerShell の構文検査、`npm audit` も成功 |
| 配布 ZIP | 同上。`c7a9bd6` から作成、94.4 MB、署名なし、未公開 | SHA-256 `1f07164e5fa591c3ddd6e70ad29fd96b6fc3a3995127f785a7999e72cc12d090`。別のコミットでは値が変わる |

未検証: Linux での実行、GitHub からの実際の Webhook 配信、本番の Discord と SSH。
