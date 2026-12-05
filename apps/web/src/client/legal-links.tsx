/**
 * プライバシーポリシーと利用規約へのリンク（Issue #167）。ログイン画面と設定画面に置く。
 * ホーム画面に追加した PWA では同じ窓で開くと戻れないので、新しいタブ（PWA ではブラウザ）で開く
 */
export const LegalLinks = () => (
  <nav aria-label="サービスについて" className="flex gap-4 text-xs text-muted-foreground">
    <a
      href="/privacy"
      target="_blank"
      rel="noopener"
      className="underline-offset-4 hover:underline"
    >
      プライバシーポリシー
    </a>
    <a href="/terms" target="_blank" rel="noopener" className="underline-offset-4 hover:underline">
      利用規約
    </a>
  </nav>
);
