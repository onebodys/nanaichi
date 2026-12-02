/**
 * iPhone のアプリを開くときの起動の引数（デバッグのビルドにだけある起動のしかた、Shared/DeviceLaunch.swift と
 * NanaichiPhone/NanaichiPhoneApp.swift）。e2e がアプリを開く agent-device は起動の環境変数を渡せないので、引数で渡す。
 *
 * テスト用の記録を使い、時計を `origin` から8倍で進め、ジャーナルから集中への切り替わりを手動にし、通知を出さない設定で読む。
 * 8倍なら集中は53秒、ジャーナルは7.5秒、休憩は38秒。ジャーナルが終わっても切り替え待ちで止まるので、短いジャーナルの間に
 * 書ききれなくても先へ進まない。通知を出す設定のままだと、開始したときに許可を求める OS の画面が出て、その間は agent-device が
 * 画面を読めない。`reset` なら開く前に記録と設定を空にする
 */
export const launchArguments = (options: { reset: boolean; appearance: "Light" | "Dark" }) =>
  Object.entries({
    NANAICHI_TIME_SCALE: "8",
    NANAICHI_TIME_ORIGIN: String(timeOrigin()),
    NANAICHI_DATABASE: "e2e-phone.sqlite",
    NANAICHI_RESET_DATABASE: options.reset ? "1" : "0",
    NANAICHI_RESET_DEFAULTS: options.reset ? "1" : "0",
    NANAICHI_APPEARANCE: options.appearance,
    NANAICHI_MANUAL_ADVANCE: "JournalToFocus",
    NANAICHI_NOTIFICATION: "0",
  }).flatMap(([name, value]) => [`-${name}`, value]);

/**
 * 速めた時計の起点（UNIX エポックからのミリ秒）。開き直しても時刻が続くよう、設定（e2e.config.ts の最初の起動）とテスト
 * （開き直し）で同じ値を使う。最初に読んだ値を環境変数 `E2E_TIME_ORIGIN` に置き、あとから起動するワーカーにも引き継ぐ
 */
const timeOrigin = (): number => {
  process.env.E2E_TIME_ORIGIN ??= String(Date.now());
  return Number(process.env.E2E_TIME_ORIGIN);
};
