# Tailscale 経由の MCP

MCP は OpenSSH の固定コマンドで接続します。melo は Linux の Unix ソケットを使用し、MCP 用の HTTP ポートを必要としません。

## 現状の確認

1. 両端で `tailscale status`、サーバーで `tailscale ip -4` と `ss -ltn` を実行します。Vostro の SSH は今回の現地確認では TCP 22 です。`9393` は待受が見つからなかったため、OS の SSH と Tailnet の両方で確認したポートを使用します。
2. Windows と Vostro が同一 Tailnet に所属しているか、ユーザー本人への端末共有で見えるかを管理画面で確認します。neruha の既存 RDP 端末が見えても、Vostro の到達性は別に調べます。RDP は現に使用している端末・ポートと接続プロファイルで前後を比較します。
3. `tailscale ping VOSTRO_NAME` と、接続者側の `Test-NetConnection VOSTRO_NAME -Port SSH_PORT` で経路とポートを確認します。SSH 初回接続前に、管理者から別経路で受け取ったホスト鍵指紋を照合してください。[Tailscale の端末接続](https://tailscale.com/docs/how-to/connect-to-devices)

## 経路がない場合の変更案

既存の Tailnet ポリシーと RDP に対する allow を維持します。同じ Tailnet なら、確認済みの haka・neruha の本人アカウントを送信元、Vostro を宛先にして、実際の SSH ポートだけを許可する grant を追加します。別 Tailnet なら Vostro だけを本人へ端末共有し、公開設定・同居サービス・既存の広い grant を点検してから、同じ SSH 範囲に絞ります。Tailscale の許可は加算されるため、既存の広い許可に狭い grant を追加するだけでは権限を縮小できません。共有の公開先やポリシー変更は管理者の確認後に行います。[端末共有とアクセス制御](https://tailscale.com/docs/features/sharing) · [grant の例](https://tailscale.com/docs/reference/examples/grants)

申請した各利用者に専用 Linux アカウント、本人の公開鍵、個別の melo 資格情報を関連付けます。`authorized_keys` の `restrict,command="..."` でシェル、PTY、転送を制限し、パスワードログインを許可しない実効設定を対象アカウントで確認します。Tailscale 側の RDP 接続条件と OpenSSH の管理口は既存設定を使用します。[melo の SSH アカウント設定](mcp-setup.md)

## クライアントの範囲

Windows、Linux、macOS のローカル Codex CLI、Claude Code は、端末の SSH から接続します。他の MCP クライアントもローカル STDIO の起動と同じ SSH 経路があれば利用できます。

Codex Cloud のローカル SSH 設定・鍵・VPN は端末から引き継がれません。Tailscale 接続が利用可能なクラウド環境では、別の承認済み VPN ID とサービス資格情報で TCP に接続する経路が公式に案内されています。クラウド側の HTTP CONNECT プロキシ経由の SSH 到達性、melo の認可、利用環境の費用は今回未検証です。現在の本番導入は承認されたローカル AI 端末だけを対象にします。[Codex の実行場所](https://learn.chatgpt.com/docs/environments/modes) · [クラウドのプライベートネットワーク](https://learn.chatgpt.com/docs/environments/cloud-environments#private-networking-vpn)
