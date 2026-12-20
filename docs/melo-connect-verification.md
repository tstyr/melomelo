# melo Connect alpha.4 検証記録

## 参加画面改善の検証

Windows 11 Pro x64（ビルド26300）、.NET SDK 10.0.103、Node.js 24.13.0。Windows の利用者設定とは別の空ディレクトリと `127.0.0.1` の OpenSSH 対応検証サーバーを使用しました。

| 条件 | 観測結果 |
| --- | --- |
| 初回と招待 | 空の初回画面、ライト・ダーク、日本語の案内、ファイル引数からの招待読み込みを実アプリで確認。別経路の確認コード1件を入力し、鍵を生成しました。 |
| 未承認と復旧 | 最初の接続で未登録鍵を拒否。「管理者の承認待ち」の案内を表示後、検証サーバーに公開鍵を登録して再試行し、利用可能な2プロジェクトを取得しました。実 Discord への送信と承認は行わず、公開鍵を登録して承認後の状態を模擬しました。 |
| 操作数と時間 | 招待ファイルを開いた状態からホームまで8クリック、確認コード入力1件、参加者のターミナル操作0件。最初の照合から約75秒（失敗1回、試験管理者の鍵登録、観測待ちを含む）。実際の承認やネットワーク設定に要する時間は別です。 |
| 再利用 | GUI の再起動後、保存済みチームと同じ鍵を使って再接続しました。 |
| AI クライアント | Codex CLI `0.179.0-alpha.5.1` と Claude Code `2.1.353` を自動検出し、隔離した設定へ GUI から1クリックずつ登録。両クライアントの再登録・修復・解除を自動試験で確認しました。Codex の保存済み登録から `list_projects` を実行。Claude Code の `mcp list` は登録を表示し、作業フォルダーの信頼確認待ちと報告しました。 |
| 自動テスト | Node.js 29件、Windows コアと OpenSSH/MCP・両 CLI の検証31項目。招待の改変・重複フィールド・期限切れ・宛先形式を拒否しました。 |
| 未検証 | 本番 Bot での新形式招待の配布から完了まで、別 PC のクリーンな Windows イメージ、Claude Code の信頼確認後の通信、実際のファイル関連付けとドラッグ＆ドロップ、複数 DPI のモニター間移動。 |

検証用の画面は本番接続情報を含まず、実際の WPF ウィンドウを拡大・縮小せずに PNG として保存しました。

### Windows 付属の鍵取得ツールで結果が返らない場合

実機で Windows 付属の `ssh-keyscan` がサーバーの応答を受信しても公開鍵を返さない事象を再現しました。プロフィールと一致する既存のホスト鍵を再利用できる修正で、実際の melo に WPF アプリから接続し、Codex CLI に登録しました。Codex はその登録を使って `desktop-extension` の共有メモリ ID 1 を取得しました。Windows コアの22項目には、既存鍵の指紋不一致と失効済み鍵の拒否が含まれます。

## alpha.4 当初の検証

2026年12月17日 JST。Windows 11 x64（ビルド26300）、.NET SDK 10.0.103、Node.js 24.13.0 を使用しました。Windows のデモ名とプロジェクトは隔離した検証用の値です。

| 項目 | 結果 |
| --- | --- |
| Windows ポータブル EXE | .NET ランタイム同梱の x64 EXE を起動し、参加プロフィールの JSON 読み込み、専用鍵作成、ワークスペースの再起動後の保持、MCP のプロジェクト取得を画面で確認。日本語・英語とダーク・ライトの切り替えを確認。 |
| 自動テスト | Node.js 26件に成功。従来23件に加え、コードのハッシュ保存、本人制限、期限、再利用拒否、承認順序、読み取り専用、失効と Guild・チャンネル制限を検証。 |
| Windows コア | 新規データディレクトリでワークスペースごとの接続分離、設定破損と復元、鍵生成、既存秘密鍵を保つ公開鍵の再生成、招待コードの非保存、ローカル期限判定を確認。 |
| 代替接続試験 | ループバック限定の OpenSSH 対応テストサーバーと実際の melo MCP を使用。Windows OpenSSH がホスト鍵を照合し、鍵違いを拒否。個別鍵の拒否、利用不可プロジェクト、サーバー未到達を識別した。 |
| AI クライアント | 実際の Codex CLI と Claude Code で追加、再実行、修復、解除を検証。既存 Codex の登録名と Claude の別の MCP エントリを保持した。PATH を隔離して Codex のみ、Claude のみが検出される場合も実行した。セットアップ GUI の常駐やモデル API 呼び出しは不要。 |
| Linux 手順 | `melo-onboard.sh`、`melo-add-mcp-user.sh`、`melo-update.sh` のシェル構文を検査。systemd を使う Linux 実機での新規アカウント発行は未検証。 |
| 未検証 | Windows のクリーンな OS イメージ、片方の CLI だけがインストールされた別 PC、実 Tailscale 経由の参加、本番 Discord での招待コマンド、neruha 本人の PC、Codex Cloud。 |

## 導入デモを再現する

隔離したフォルダーの Windows 端末で `npm ci` と `npm test` を実行します。テスト専用の Python 依存を導入できる環境では、検証サーバーを起動できます。ソケットは `127.0.0.1` の空きポートだけにバインドします。

```powershell
python -m venv "$env:TEMP\melo-connect-fixture-venv"
& "$env:TEMP\melo-connect-fixture-venv\Scripts\python.exe" -m pip install -r connect/Melo.Connect.Tests/fixture/requirements.txt
& "$env:TEMP\melo-connect-fixture-venv\Scripts\python.exe" connect/Melo.Connect.Tests/fixture/ssh-lab.py "$env:TEMP\melo-connect-fixture-data"
```

サーバーを残したまま別の端末で実行します。検証クライアントは一時ワークスペースの一意の名前で AI クライアントを登録し、その登録を終了時に解除します。

```powershell
dotnet run --project connect/Melo.Connect.Tests -- --ssh-fixture "$env:TEMP\melo-connect-fixture-data\test.json" "$env:TEMP\melo-connect-fixture-data\workspace"
```

画面からデモする場合は、出力された `profile.json` を取り込み、生成した公開鍵だけを検証フォルダーの `authorized-key.pub` に置き、接続を確認します。配布用のスクリーンショットは、この隔離ワークスペースのホーム、参加ウィザード、英語・ライトテーマの接続診断です。

書き出した接続診断 JSON を検査し、検証先の IP、SSH ユーザー、鍵名、ワークスペース名が含まれていないことを確認しました。
