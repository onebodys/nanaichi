import NanaichiDomain
import NanaichiPresentation
import SwiftUI
import UIKit

/// iPhone のホーム（docs/PRODUCT.md「画面」）。タイマーだけを、スクロールせずに画面に収める。ジャーナル記入は
/// ツールバーの鉛筆のボタンで開くシートで書く（Issue #121。シートは `PhoneRootView` が出す）。
/// タイムラインは出さない（Issue #70 のやらないこと）。iPad でも同じ画面を、読みやすい幅にして中央に置く
struct HomeView: View {
    let timer: TimerModel
    let composer: JournalComposer
    /// アカウントの画面を開く
    let openAccount: () -> Void
    /// 記入のシートを開く
    let openJournal: () -> Void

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
                        JournalButton(
                            composer: composer, inJournalPhase: timer.view.journalPhase != nil, open: openJournal)
                    }
                }
        }
        // セッション中は画面の自動消灯を防ぐ（docs/PRODUCT.md「タイマー」）
        .onChange(of: timer.view.isInSession, initial: true) { _, inSession in
            UIApplication.shared.isIdleTimerDisabled = inSession
        }
    }
}

/// ホームに重ねるシート。シートは1つずつしか出せないので、どれを出すかを `PhoneRootView` の1か所で決める（Issue #121）
private enum PhoneSheet: Hashable, Identifiable {
    case account
    case journal
    /// ログインした直後の、この端末の記録を取り込むかの確かめ。アカウントの画面を閉じたあとも残っていれば出す
    case importPrompt

    var id: Self { self }
}

/// 記入のシートを自動で開いたジャーナルのフェーズ。セッションが違えば、同じラウンド・セットでも別のフェーズ
private struct JournalPhaseKey: Hashable {
    let session: SessionId
    let phase: Phase
}

/// 記録先が替わったら、ホームを作り直す（Web でページを読み込み直すのと同じ、ADR 0019）。前の記録先の画面の状態
/// を次の記録先に持ち越さない（ジャーナル記入の本文は記録先ごとの `PhoneServices` が持ち、記入のシートは閉じる）。
/// アカウントの画面と知らせは作り直さずに出し続ける
struct PhoneRootView: View {
    let model: PhoneModel
    /// 人が開いたか、ジャーナルのフェーズに入って開くシート
    @State private var requested: PhoneSheet?
    /// 出しているシート。出し始めてから閉じ終わる（`onDismiss`）まで。閉じていく途中に次のシートを出そうとすると
    /// 出せずに残ることがあるので、閉じ終わるまでほかのシートを出さない
    @State private var onScreen: PhoneSheet?
    /// 記入のシートを最後に自動で開いた（開いていた）ジャーナルのフェーズ。同じフェーズの間は、閉じても開き直さない
    @State private var autoOpenedJournal: JournalPhaseKey?
    @Environment(\.scenePhase) private var scenePhase

    private var services: PhoneServices { model.services }

    var body: some View {
        HomeView(
            timer: services.timer, composer: services.composer, openAccount: { requested = .account },
            openJournal: { requested = .journal }
        )
        .id(ObjectIdentifier(services))
        .sheet(item: shownSheet, onDismiss: sheetDismissed) { sheet in
            Group {
                switch sheet {
                case .account: AccountScreen(model: model)
                case .journal: JournalSheet(timer: services.timer, composer: services.composer)
                case .importPrompt:
                    if let importer = model.importer { ImportSheet(importer: importer) }
                }
            }
            .onAppear { onScreen = sheet }
        }
        .onChange(of: journalPhaseKey, initial: true) { openJournalIfDue() }
        .onChange(of: scenePhase) { openJournalIfDue() }
        // 記録先が替わったら、前の記録先の記入のシートを閉じる
        .onChange(of: ObjectIdentifier(services)) {
            if requested == .journal { requested = nil }
        }
        .alert(
            "ログインが切れました",
            isPresented: Binding(
                get: { requested == nil && onScreen == nil && model.signedOutByExpiry },
                set: { model.signedOutByExpiry = $0 })
        ) {
            Button("OK") {}
        } message: {
            Text("\(model.thisDevice.name) の記録に戻りました。同期するには、アカウントからもう一度ログインしてください。")
        }
    }

    /// 出すシート。頼まれたものがなく、ほかのシートを閉じ終えていれば、取り込むかの確かめが残っていればそれを出す
    /// （アカウントの画面からログインしたときは、アカウントの画面の中で確かめる）
    private var shownSheet: Binding<PhoneSheet?> {
        Binding(
            get: {
                let importDue = model.importer?.prompt != nil && (onScreen == nil || onScreen == .importPrompt)
                return requested ?? (importDue ? .importPrompt : nil)
            },
            set: { sheet in
                // 下にはらって閉じた。取り込むかの確かめなら、取り込んでいる途中でなければもう出さない
                if sheet == nil, requested == nil, let importer = model.importer, !importer.isRunning {
                    importer.prompting = false
                }
                requested = sheet
            })
    }

    private func sheetDismissed() {
        onScreen = nil
        requested = nil
        openJournalIfDue()
    }

    private var journalPhaseKey: JournalPhaseKey? {
        guard let session = services.timer.view.writableSession, let phase = services.timer.view.journalPhase else {
            return nil
        }
        return JournalPhaseKey(session: session, phase: phase)
    }

    /// ジャーナルのフェーズに入ったら、すぐ書けるよう記入のシートを開く（Web で入力欄にカーソルを置くのに当たる）。
    /// 開くのは同じフェーズで1回だけで、閉じても開き直さない（鉛筆のボタンからまた開ける）。アプリが前にいないときと、
    /// ほかのシートを出しているあいだは待ち、前に戻ったときと閉じ終えたときに、まだそのフェーズにいれば開く
    private func openJournalIfDue() {
        guard let key = journalPhaseKey, key != autoOpenedJournal else { return }
        if requested == .journal || onScreen == .journal {
            // 人がもう開いている。閉じたあとに開き直さない
            autoOpenedJournal = key
            return
        }
        guard scenePhase == .active, requested == nil, onScreen == nil, model.importer?.prompt == nil else { return }
        autoOpenedJournal = key
        requested = .journal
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
