# melo Connect alpha.4 検証記録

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
