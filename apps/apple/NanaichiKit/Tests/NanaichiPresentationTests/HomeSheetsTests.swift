import Testing

@testable import NanaichiPresentation

/// ジャーナルのフェーズは「セッション・セット」の文字で表す
private func context(
    journal: String? = nil, active: Bool = true, importDue: Bool = false, alerting: Bool = false
) -> HomeSheetContext<String> {
    HomeSheetContext(journalPhase: journal, isActive: active, importDue: importDue, alerting: alerting)
}

@Test("何も出していないときに頼んだシートはすぐ出る")
func requestShowsAtOnce() {
    var sheets = HomeSheets<String>()
    sheets.request(.account, context())
    #expect(sheets.shown == .account)
    #expect(!sheets.isClear)
}

@Test("閉じている途中に頼んだシートは、閉じ終えるまで出さず、閉じ終えたら出す")
func requestWhileClosingWaits() {
    var sheets = HomeSheets<String>()
    sheets.request(.journal, context())
    #expect(sheets.close() == .journal)
    sheets.request(.account, context())
    #expect(sheets.shown == nil)
    sheets.dismissed(context())
    #expect(sheets.shown == .account)
}

@Test("閉じている途中に頼んだシートは、閉じ終えたときにログインが切れた知らせを出していても、知らせより先に出す")
func requestWhileClosingComesBeforeTheAlert() {
    var sheets = HomeSheets<String>()
    sheets.request(.journal, context())
    sheets.close()
    sheets.request(.account, context())
    #expect(!sheets.isClear)
    sheets.dismissed(context(alerting: true))
    #expect(sheets.shown == .account)
}

@Test("閉じ始めを知らないまま閉じ終えたら、何も出していない")
func dismissedWithoutCloseClears() {
    var sheets = HomeSheets<String>()
    sheets.request(.account, context())
    sheets.dismissed(context())
    #expect(sheets.shown == nil)
    #expect(sheets.isClear)
}

@Test("出しているシートを閉じ始めると、どのシートを閉じたかがわかり、閉じている間は出さない")
func closeReportsTheSheet() {
    var sheets = HomeSheets<String>()
    #expect(sheets.close() == nil)
    sheets.refresh(context(importDue: true))
    #expect(sheets.close() == .importPrompt)
    #expect(sheets.shown == nil)
    #expect(sheets.close() == nil)
}

@Test("ジャーナルのフェーズに入ると記入のシートを開き、閉じても同じフェーズでは開き直さない")
func journalOpensOncePerPhase() {
    var sheets = HomeSheets<String>()
    sheets.refresh(context(journal: "S1・1"))
    #expect(sheets.shown == .journal)
    sheets.close()
    sheets.dismissed(context(journal: "S1・1"))
    #expect(sheets.shown == nil)
    sheets.refresh(context(journal: "S1・1"))
    #expect(sheets.shown == nil)
}

@Test("次のジャーナルのフェーズと、別のセッションの同じセットのジャーナルでは、また開く")
func journalOpensForEachPhase() {
    var sheets = HomeSheets<String>()
    sheets.refresh(context(journal: "S1・1"))
    sheets.close()
    sheets.dismissed(context(journal: nil))
    sheets.refresh(context(journal: "S1・2"))
    #expect(sheets.shown == .journal)
    sheets.close()
    sheets.dismissed(context(journal: nil))
    sheets.refresh(context(journal: "S2・2"))
    #expect(sheets.shown == .journal)
}

@Test("アカウントの画面を出している間にジャーナルに入ると、閉じ終えてから記入のシートを開く")
func journalWaitsForTheAccountScreen() {
    var sheets = HomeSheets<String>()
    sheets.request(.account, context())
    sheets.refresh(context(journal: "S1・1"))
    #expect(sheets.shown == .account)
    sheets.close()
    sheets.refresh(context(journal: "S1・1"))
    #expect(sheets.shown == nil)
    sheets.dismissed(context(journal: "S1・1"))
    #expect(sheets.shown == .journal)
}

@Test("閉じ終えたときにジャーナルが終わっていれば、記入のシートは開かない")
func journalDoesNotOpenAfterThePhase() {
    var sheets = HomeSheets<String>()
    sheets.request(.account, context())
    sheets.refresh(context(journal: "S1・1"))
    sheets.close()
    sheets.dismissed(context(journal: nil))
    #expect(sheets.shown == nil)
}

@Test("アプリが前にいないあいだは開かず、前に戻ったときにまだジャーナルなら開く")
func journalWaitsUntilActive() {
    var sheets = HomeSheets<String>()
    sheets.refresh(context(journal: "S1・1", active: false))
    #expect(sheets.shown == nil)
    sheets.refresh(context(journal: "S1・1", active: true))
    #expect(sheets.shown == .journal)
}

@Test("ログインが切れた知らせを出している間は何も出さず、知らせを閉じたら出す")
func sheetsWaitForTheAlert() {
    var sheets = HomeSheets<String>()
    sheets.refresh(context(journal: "S1・1", alerting: true))
    #expect(sheets.shown == nil)
    #expect(sheets.isClear)
    sheets.refresh(context(journal: "S1・1", alerting: false))
    #expect(sheets.shown == .journal)
}

@Test("人が開いている記入のシートの間にジャーナルに入ったら、閉じたあとに開き直さない")
func journalOpenedByHandIsNotReopened() {
    var sheets = HomeSheets<String>()
    sheets.request(.journal, context())
    sheets.refresh(context(journal: "S1・1"))
    sheets.close()
    sheets.dismissed(context(journal: "S1・1"))
    #expect(sheets.shown == nil)
}

@Test("人が開いた記入のシートを閉じている途中にジャーナルに入ったら、閉じ終えてから記入のシートを開く")
func journalBeginningWhileClosingOpensAfterwards() {
    var sheets = HomeSheets<String>()
    sheets.request(.journal, context())
    sheets.close()
    sheets.refresh(context(journal: "S1・1"))
    #expect(sheets.shown == nil)
    sheets.dismissed(context(journal: "S1・1"))
    #expect(sheets.shown == .journal)
}

@Test("取り込むかの確かめは記入のシートより先に出し、答えたら閉じ、閉じ終えてから記入のシートを開く")
func importPromptComesFirst() {
    var sheets = HomeSheets<String>()
    sheets.refresh(context(journal: "S1・1", importDue: true))
    #expect(sheets.shown == .importPrompt)
    sheets.refresh(context(journal: "S1・1", importDue: false))
    #expect(sheets.shown == nil)
    sheets.dismissed(context(journal: "S1・1", importDue: false))
    #expect(sheets.shown == .journal)
}

@Test("記録先が替わったら記入のシートと取り込むかの確かめを閉じ、アカウントの画面は閉じない")
func recordStoreChangeClosesStoreSheets() {
    var journal = HomeSheets<String>()
    journal.request(.journal, context())
    journal.recordStoreChanged()
    #expect(journal.shown == nil)
    #expect(journal.slot == .closing(.journal, next: nil))

    var account = HomeSheets<String>()
    account.request(.account, context())
    account.recordStoreChanged()
    #expect(account.shown == .account)
}

@Test("記録先が替わったら、閉じ終えるのを待っている記入のシートも出さない")
func recordStoreChangeDropsWaitingJournal() {
    var sheets = HomeSheets<String>()
    sheets.request(.account, context())
    sheets.close()
    sheets.request(.journal, context())
    sheets.recordStoreChanged()
    sheets.dismissed(context())
    #expect(sheets.shown == nil)
}
