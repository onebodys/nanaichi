import XCTest

/// Watch の画面と、iPhone 経由の操作（Issue #72、Issue #122）。
///
/// watchOS のシミュレーターの XCUITest は iPhone のアプリを一緒に動かせないので、iPhone の代わり（`StubPhoneLink`）に
/// つないで起動する。代わりの iPhone は、iPhone のアプリと同じく Watch の頼みを記録先のワークフローに通す。
/// 画面はいちばん小さい Apple Watch SE 3（40mm）で確かめる（`scripts/ui-test.sh` が選ぶ）
final class WatchTimerTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    /// `startedAgo` は、開始したセッションを何秒前に始めたことにするか。`manualAdvance` は手動にするフェーズの切り替わり、
    /// `losesAnswers` は、記録先には通したうえで答えを返さない開始・操作の頼みの数。`currentDelay` は今の様子の頼みに
    /// 答えるまでの秒数、`losesCurrent` は答えを返さない今の様子の頼みの数（`StubPhoneLink`）
    @MainActor
    private func launch(
        phone: String, startsAfter: Double? = nil, startedAgo: Double? = nil, manualAdvance: String? = nil,
        losesAnswers: Int? = nil, currentDelay: Double? = nil, losesCurrent: Int? = nil, showsVibrations: Bool = false
    ) -> XCUIApplication {
        var environment: [String: String] = [:]
        if let startsAfter { environment["NANAICHI_WATCH_PHONE_STARTS_AFTER"] = String(startsAfter) }
        if let startedAgo { environment["NANAICHI_WATCH_PHONE_STARTED_AGO"] = String(startedAgo) }
        if let manualAdvance { environment["NANAICHI_MANUAL_ADVANCE"] = manualAdvance }
        if let losesAnswers { environment["NANAICHI_WATCH_PHONE_LOSES_ANSWERS"] = String(losesAnswers) }
        if let currentDelay { environment["NANAICHI_WATCH_PHONE_CURRENT_DELAY"] = String(currentDelay) }
        if let losesCurrent { environment["NANAICHI_WATCH_PHONE_LOSES_CURRENT"] = String(losesCurrent) }
        if showsVibrations { environment["NANAICHI_WATCH_SHOW_VIBRATIONS"] = "1" }
        return launchWatch(phone: phone, environment: environment)
    }

    /// Watch で開始・一時停止・再開・中断・終了すると、iPhone の記録先でその操作をしたのと同じ様子になる
    @MainActor
    func testOperatesThroughPhone() {
        let app = launch(phone: "stub")
        let start = app.buttons["timer.start"]
        assertIconButton(start, reads: "開始")
        waitUntilEnabled(start)
        XCTAssertFalse(app.images["watch.unreachable"].exists)
        assertFitsOnScreen(app, screenshot: "01-開始前")

        tapWhenEnabled(start)
        waitFor(app, "timer.phase", toRead: "集中")
        waitFor(app, "timer.position", toRead: "1ラウンド目・1セット目")
        let countdown = app.staticTexts["timer.countdown"]
        XCTAssertTrue(countdown.waitForExistence(timeout: 10))
        XCTAssertTrue(countdown.label.hasPrefix("残り 6分"), "残り時間が出ない: \(countdown.label)")
        assertIconButton(app.buttons["operation.Pause"], reads: "一時停止")
        assertIconButton(app.buttons["operation.Abort"], reads: "中断")
        assertIconButton(app.buttons["operation.End"], reads: "終了")
        assertIconButton(app.buttons["watch.record"], reads: "録音")
        assertFitsOnScreen(app, screenshot: "02-集中中")

        app.buttons["operation.Pause"].tap()
        XCTAssertTrue(app.images["timer.paused"].waitForExistence(timeout: 10), "一時停止中にならない")
        assertIconButton(app.buttons["operation.Resume"], reads: "再開")
        XCTAssertFalse(app.buttons["operation.Pause"].exists, "一時停止中にも一時停止が出ている")
        let pausedAt = countdown.label
        Thread.sleep(forTimeInterval: 2)
        XCTAssertEqual(countdown.label, pausedAt, "一時停止中に残り時間が進む")
        assertFitsOnScreen(app, screenshot: "03-一時停止中")

        app.buttons["operation.Resume"].tap()
        XCTAssertTrue(app.buttons["operation.Pause"].waitForExistence(timeout: 10), "再開しても一時停止が出ない")
        XCTAssertFalse(app.images["timer.paused"].exists, "再開しても一時停止中のまま")

        app.buttons["operation.Abort"].tap()
        waitFor(app, "timer.phase", toRead: "待機")
        XCTAssertTrue(app.staticTexts["timer.idle"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["operation.Abort"].exists, "待機でも中断が出ている")
        assertIconButton(app.buttons["operation.End"], reads: "終了")
        assertFitsOnScreen(app, screenshot: "04-中断して待機")

        app.buttons["operation.End"].tap()
        XCTAssertTrue(app.buttons["timer.start"].waitForExistence(timeout: 10), "終了しても次のセッションを始められない")
        XCTAssertFalse(app.staticTexts["timer.phase"].exists, "終了してもセッション中の画面のまま")
    }

    /// ジャーナルと休憩の画面も、一時停止中も含めて SE 3（40mm）にスクロールせずに収まり、Watch で一時停止・終了できる。
    /// ジャーナル中は中断を出さず、休憩中の休憩スキップは iPhone で行う
    @MainActor
    func testJournalAndBreakFitOnScreen() {
        // 集中の7分と30秒
        let journal = launch(phone: "stub", startedAgo: 7 * 60 + 30)
        tapWhenEnabled(journal.buttons["timer.start"])
        waitFor(journal, "timer.phase", toRead: "ジャーナル")
        assertIconButton(journal.buttons["operation.Pause"], reads: "一時停止")
        XCTAssertFalse(journal.buttons["operation.Abort"].exists, "ジャーナル中に中断が出ている")
        assertFitsOnScreen(journal, screenshot: "05-ジャーナル中")
        journal.buttons["operation.Pause"].tap()
        XCTAssertTrue(journal.images["timer.paused"].waitForExistence(timeout: 10), "ジャーナルが一時停止中にならない")
        assertIconButton(journal.buttons["operation.Resume"], reads: "再開")
        assertFitsOnScreen(journal, screenshot: "06-一時停止中のジャーナル")
        journal.buttons["operation.End"].tap()
        XCTAssertTrue(journal.buttons["timer.start"].waitForExistence(timeout: 10), "ジャーナル中に終了できない")
        journal.terminate()

        // 3セットの24分と30秒
        let breakTime = launch(phone: "stub", startedAgo: 24 * 60 + 30)
        tapWhenEnabled(breakTime.buttons["timer.start"])
        waitFor(breakTime, "timer.phase", toRead: "休憩")
        waitFor(breakTime, "timer.position", toRead: "1ラウンド目")
        assertIconButton(breakTime.buttons["operation.Pause"], reads: "一時停止")
        assertIconButton(breakTime.buttons["operation.End"], reads: "終了")
        XCTAssertFalse(breakTime.buttons["operation.SkipBreak"].exists, "休憩スキップが Watch に出ている")
        assertFitsOnScreen(breakTime, screenshot: "07-休憩中")
        breakTime.buttons["operation.Pause"].tap()
        XCTAssertTrue(breakTime.images["timer.paused"].waitForExistence(timeout: 10), "休憩が一時停止中にならない")
        assertIconButton(breakTime.buttons["operation.Resume"], reads: "再開")
        assertFitsOnScreen(breakTime, screenshot: "08-一時停止中の休憩")
        breakTime.buttons["operation.End"].tap()
        XCTAssertTrue(breakTime.buttons["timer.start"].waitForExistence(timeout: 10), "休憩中に終了できない")
    }

    /// 手動の切り替わりの切り替え待ちも SE 3（40mm）に収まり、進めるのは iPhone で行うと出す
    @MainActor
    func testAwaitingAdvanceFitsOnScreen() {
        let app = launch(phone: "stub", startedAgo: 7 * 60 + 5, manualAdvance: "FocusToJournal")
        tapWhenEnabled(app.buttons["timer.start"])
        waitFor(app, "timer.phase", toRead: "切り替え待ち")
        XCTAssertTrue(app.staticTexts["watch.advanceOnPhone"].exists, "進めるのは iPhone で、と出ない")
        assertIconButton(app.buttons["operation.End"], reads: "終了")
        XCTAssertFalse(app.buttons["operation.Advance"].exists, "進めるが Watch に出ている")
        assertFitsOnScreen(app, screenshot: "09-切り替え待ち")
    }

    /// 開始の答えが Watch に返らなかったら、届かなかったと重ねて出し、今の様子を頼み直す。
    /// iPhone には届いて記録されていたので、セッションが始まった様子に替わる
    @MainActor
    func testUnansweredRequestResyncs() {
        let app = launch(phone: "stub", losesAnswers: 1)
        tapWhenEnabled(app.buttons["timer.start"])
        // watchOS のアラートは XCUITest の alerts に出ないので、文言で探す
        let notice = app.staticTexts["iPhone に届きませんでした。もう一度お試しください。"]
        XCTAssertTrue(notice.waitForExistence(timeout: 10), "答えが返らなかったことを出さない")
        attachScreenshot(named: "13-iPhone から答えが返らなかった")
        app.buttons["OK"].tap()
        waitFor(app, "timer.phase", toRead: "集中")
        XCTAssertTrue(app.buttons["operation.Pause"].waitForExistence(timeout: 10))
        waitUntilEnabled(app.buttons["operation.Pause"])
    }

    /// iPhone に届くようになっても、今の様子を確かめ終えるまでは押せない。確かめの答えが返らなければ、押せないまま頼み直し、
    /// 確かめられたら押せるようにする。代わりの iPhone は今の様子に3秒かけて答え、1回目は答えを返さない
    @MainActor
    func testButtonsWaitUntilCurrentIsConfirmed() {
        let app = launch(phone: "stub", currentDelay: 3, losesCurrent: 1)
        let start = app.buttons["timer.start"]
        XCTAssertFalse(start.isEnabled, "今の様子を確かめ終える前に開始を押せる")
        // 1回目の確かめ（3秒）が答えを返さずに終わったあと、頼み直しの答え（さらに1秒待って3秒）を待っているところ
        Thread.sleep(forTimeInterval: 4.5)
        XCTAssertFalse(start.isEnabled, "今の様子を確かめられなかったのに開始を押せる")
        waitUntilEnabled(start)
    }

    /// 集中からジャーナルへの切り替わりで、1回の知らせとして振動を3回続けて鳴らし、それきり鳴らさない（Issue #73）。
    /// 集中の残りが数秒のセッションを始める。振動そのものはシミュレーターで感じられないので、鳴らした振動の数を読む
    @MainActor
    func testVibratesOnceOnPhaseChange() {
        let app = launch(phone: "stub", startedAgo: 7 * 60 - 12, showsVibrations: true)
        let start = app.buttons["timer.start"]
        XCTAssertTrue(start.waitForExistence(timeout: 10))
        waitFor(app, "watch.vibrations", toRead: "0")

        tapWhenEnabled(start)
        waitFor(app, "timer.phase", toRead: "集中")
        attachScreenshot(named: "14-振動で知らせる集中中")

        waitFor(app, "timer.phase", toRead: "ジャーナル", timeout: 20)
        waitFor(app, "watch.vibrations", toRead: "3")
        // 同じ切り替わりで、もう一度は知らせない
        Thread.sleep(forTimeInterval: 3)
        waitFor(app, "watch.vibrations", toRead: "3", timeout: 1)
        attachScreenshot(named: "15-ジャーナルに切り替わって振動した")
    }

    /// iPhone の側で始めたセッションが、Watch の表示に出る。Watch では何も押さない
    @MainActor
    func testShowsSessionStartedOnPhone() {
        let app = launch(phone: "stub", startsAfter: 3)
        waitFor(app, "timer.phase", toRead: "集中", timeout: 20)
        XCTAssertTrue(app.buttons["operation.Pause"].waitForExistence(timeout: 10))
        attachScreenshot(named: "10-iPhone で始めたセッション")
    }

    /// iPhone に届かないあいだは開始を押せず、届かないことを記号で出す
    @MainActor
    func testPhoneUnreachable() {
        let app = launch(phone: "unreachable")
        let start = app.buttons["timer.start"]
        XCTAssertTrue(start.waitForExistence(timeout: 10))
        let unreachable = app.images["watch.unreachable"]
        XCTAssertTrue(unreachable.waitForExistence(timeout: 10))
        XCTAssertEqual(unreachable.label, "iPhone に繋がっていません")
        XCTAssertFalse(start.isEnabled, "iPhone に届かないのに開始を押せる")
        assertFitsOnScreen(app, screenshot: "11-iPhone に繋がっていない")
    }

    /// セッション中に iPhone に届かなくなっても、届かないことの記号をフェーズの横に並べて SE 3（40mm）に収まり、操作できない。
    /// 代わりの iPhone が、ジャーナルに入ったセッションを始めたあと届かなくなる
    @MainActor
    func testPhoneUnreachableInSessionFitsOnScreen() {
        let app = launch(phone: "unreachable", startsAfter: 0, startedAgo: 7 * 60 + 30)
        waitFor(app, "timer.phase", toRead: "ジャーナル")
        XCTAssertTrue(app.images["watch.unreachable"].waitForExistence(timeout: 10))
        let pause = app.buttons["operation.Pause"]
        XCTAssertTrue(pause.waitForExistence(timeout: 10))
        XCTAssertFalse(pause.isEnabled, "iPhone に届かないのに一時停止を押せる")
        XCTAssertFalse(app.buttons["operation.End"].isEnabled, "iPhone に届かないのに終了を押せる")
        assertFitsOnScreen(app, screenshot: "12-セッション中に iPhone に繋がっていない")
    }
}
