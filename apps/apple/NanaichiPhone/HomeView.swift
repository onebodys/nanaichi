import NanaichiAccount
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

/// 出しているシートと、出したときの記録先の画面の状態。出してから閉じ終えるまで同じものを使い、記録先が替わっても
/// 前の記録先の記入を次の記録先の入力欄に出さない（前の記録先で出したシートは閉じる、`HomeSheets.recordStoreChanged`）
private struct PresentedSheet: Identifiable {
    let sheet: HomeSheet
    let services: PhoneServices
    let importer: ImportModel?

    var id: HomeSheet { sheet }
}

/// 記入のシートを自動で開いたジャーナルのフェーズ。セッションが違えば、同じラウンド・セットでも別のフェーズ
private struct JournalPhaseKey: Hashable, Sendable {
    let session: SessionId
    let phase: Phase
}

/// 記録先が替わったら、ホームを作り直す（Web でページを読み込み直すのと同じ、ADR 0019）。前の記録先の画面の状態
/// を次の記録先に持ち越さない（ジャーナル記入の本文は記録先ごとの `PhoneServices` が持ち、記入のシートは閉じる）。
/// アカウントの画面と知らせは作り直さずに出し続ける。
///
/// ホームに重ねるシート（アカウントの画面・記入のシート・取り込むかの確かめ）は1つずつしか出せないので、どれをいつ出すかは
/// `HomeSheets` が決め、ここは画面の出来事を伝えて、決めたシートを出すだけにする（Issue #121）
struct PhoneRootView: View {
    let model: PhoneModel
    @State private var sheets = HomeSheets<JournalPhaseKey>()
    /// `sheets` が出しているシート（閉じている途中も）。出したときに作り、閉じ終えたら捨てる
    @State private var presented: PresentedSheet?
    @Environment(\.scenePhase) private var scenePhase

    private var services: PhoneServices { model.services }

    var body: some View {
        HomeView(
            timer: services.timer, composer: services.composer, openAccount: { update { $0.request(.account, $1) } },
            openJournal: { update { $0.request(.journal, $1) } }
        )
        .id(ObjectIdentifier(services))
        .sheet(item: shownSheet, onDismiss: sheetDismissed) { presented in
            switch presented.sheet {
            case .account: AccountScreen(model: model)
            case .journal: JournalSheet(timer: presented.services.timer, composer: presented.services.composer)
            case .importPrompt:
                if let importer = presented.importer { ImportSheet(importer: importer) }
            }
        }
        .onChange(of: context, initial: true) { update { $0.refresh($1) } }
        .onChange(of: ObjectIdentifier(services)) {
            // 閉じるのは前の記録先で出したシートだけ。いまの記録先で出したばかりのものは閉じない
            guard let presented, presented.services !== services else { return }
            update { sheets, _ in sheets.recordStoreChanged() }
        }
        .alert(
            "ログインが切れました",
            isPresented: Binding(
                get: { sheets.isClear && model.signedOutByExpiry }, set: { model.signedOutByExpiry = $0 })
        ) {
            Button("OK") {}
        } message: {
            Text("\(model.thisDevice.name) の記録に戻りました。同期するには、アカウントからもう一度ログインしてください。")
        }
    }

    private var context: HomeSheetContext<JournalPhaseKey> {
        HomeSheetContext(
            journalPhase: journalPhaseKey, isActive: scenePhase == .active, importDue: model.importer?.prompt != nil,
            alerting: model.signedOutByExpiry)
    }

    private var journalPhaseKey: JournalPhaseKey? {
        guard let session = services.timer.view.writableSession, let phase = services.timer.view.journalPhase else {
            return nil
        }
        return JournalPhaseKey(session: session, phase: phase)
    }

    /// 出すシート。閉じている途中は出さない（`HomeSheets.shown`）
    private var shownSheet: Binding<PresentedSheet?> {
        Binding(
            get: { sheets.shown == nil ? nil : presented },
            set: { sheet in
                guard sheet == nil else { return }
                // 下にはらった・閉じるボタンで閉じ始めた。取り込むかの確かめなら、取り込んでいる途中でなければもう出さない
                update { sheets, _ in
                    if sheets.close() == .importPrompt, let importer = presented?.importer, !importer.isRunning {
                        importer.prompting = false
                    }
                }
            })
    }

    private func sheetDismissed() {
        presented = nil
        update { $0.dismissed($1) }
    }

    /// 出来事を `HomeSheets` に伝える。新しくシートを出したら、いまの記録先の画面の状態と組にする
    private func update(_ change: (inout HomeSheets<JournalPhaseKey>, HomeSheetContext<JournalPhaseKey>) -> Void) {
        change(&sheets, context)
        if presented == nil, let sheet = sheets.shown {
            presented = PresentedSheet(sheet: sheet, services: services, importer: model.importer)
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
                LegalSection()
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

/// プライバシーポリシーと利用規約（Issue #167）。Web のページ（`/privacy`・`/terms`）を、アプリの外のブラウザ（Safari など）で開く。
/// 開発用のサーバーにつないでいても、載せているのは本番のページなので本番の URL を開く
private struct LegalSection: View {
    var body: some View {
        Section {
            Link("プライバシーポリシー", destination: Self.page("privacy"))
                .accessibilityIdentifier("account.privacy")
            Link("利用規約", destination: Self.page("terms"))
                .accessibilityIdentifier("account.terms")
        }
    }

    private static func page(_ path: String) -> URL {
        AccountServer.production.appending(path: path)
    }
}
