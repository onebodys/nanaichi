import NanaichiPresentation
import SwiftUI
import UIKit

/// iPhone のホーム（docs/PRODUCT.md「画面」）。タイマーだけを、スクロールせずに画面に収める。ジャーナル記入は
/// ツールバーの鉛筆のボタンで開くシートで書き、ジャーナルのフェーズに入ったらシートを自動で開く（Issue #121）。
/// タイムラインは出さない（Issue #70 のやらないこと）。iPad でも同じ画面を、読みやすい幅にして中央に置く
struct HomeView: View {
    let timer: TimerModel
    /// ほかのシート（アカウントの画面、取り込むかの確かめ）を出している。シートは1つずつしか出せないので、
    /// その間はジャーナルのフェーズに入っても記入のシートを自動で開かない。閉じたときにも開き直さない（閉じていく
    /// 途中に出そうとすると出せずに `showsJournal` が true のまま残り、鉛筆のボタンで開けなくなりうる）
    let presentingOther: Bool
    /// アカウントの画面を開く
    let openAccount: () -> Void
    @State private var composer: JournalComposer
    @State private var showsJournal = false

    init(timer: TimerModel, presentingOther: Bool, openAccount: @escaping () -> Void) {
        self.timer = timer
        self.presentingOther = presentingOther
        self.openAccount = openAccount
        _composer = State(initialValue: JournalComposer(timer: timer))
    }

    var body: some View {
        NavigationStack {
            TimerPane(model: timer, layout: .phone)
                .frame(maxWidth: 640)
                .frame(maxWidth: .infinity)
                .navigationTitle("nanaichi")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button(action: openAccount) {
                            Label("アカウント", systemImage: "person.crop.circle")
                        }
                        .accessibilityIdentifier("toolbar.account")
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        TodayFocusView(today: timer.todayFocus)
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        JournalButton(composer: composer, inJournalPhase: timer.view.journalPhase != nil) {
                            showsJournal = true
                        }
                    }
                }
        }
        .sheet(isPresented: $showsJournal) {
            JournalSheet(timer: timer, composer: composer)
        }
        // ジャーナルのフェーズに入ったら、すぐ書けるよう記入のシートを開く（Web で入力欄にカーソルを置くのに当たる）。
        // 閉じても、鉛筆のボタンからまた開ける
        .onChange(of: timer.view.journalPhase) { _, phase in
            if phase != nil, !presentingOther, false { showsJournal = true }
        }
        // セッション中は画面の自動消灯を防ぐ（docs/PRODUCT.md「タイマー」）
        .onChange(of: timer.view.isInSession, initial: true) { _, inSession in
            UIApplication.shared.isIdleTimerDisabled = inSession
        }
    }
}

/// 記録先が替わったら、ホームを作り直す（Web でページを読み込み直すのと同じ、ADR 0019）。前の記録先の画面の状態
/// （`@State` を含む）を次の記録先に持ち越さない。アカウントの画面と知らせは作り直さずに出し続ける
struct PhoneRootView: View {
    let model: PhoneModel
    @State private var showsAccount = false

    var body: some View {
        HomeView(
            timer: model.services.timer, presentingOther: showsAccount || model.importer?.prompt != nil
        ) { showsAccount = true }
            .id(ObjectIdentifier(model.services))
            .sheet(isPresented: $showsAccount) { AccountScreen(model: model) }
            // アカウントの画面からログインしたときは、そちらで確かめる
            .importPrompt(model.importer, enabled: !showsAccount)
            .alert(
                "ログインが切れました",
                isPresented: Binding(
                    get: { !showsAccount && model.signedOutByExpiry }, set: { model.signedOutByExpiry = $0 })
            ) {
                Button("OK") {}
            } message: {
                Text("\(model.thisDevice.name) の記録に戻りました。同期するには、アカウントからもう一度ログインしてください。")
            }
    }
}

/// アカウントの画面。ログインとログアウト、この端末に残っている記録の取り込み（Mac の設定のアカウントのタブと同じ欄）
private struct AccountScreen: View {
    let model: PhoneModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                AccountSection(model: model)
                if let importer = model.importer { DeviceRecordsSection(importer: importer) }
            }
            .navigationTitle("アカウント")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("閉じる") { dismiss() }
                        .accessibilityIdentifier("account.close")
                }
            }
        }
        .importPrompt(model.importer)
    }
}
