import XCTest

/// Watch の音声入力の録音（GLOSSARY の「録音」、Issue #74）。
///
/// マイクの代わり（`StubRecorder`）で録音し、iPhone の代わり（`StubPhoneLink`）が、iPhone のアプリと同じく録音を記録先に書いて
/// 結果を返す（文字にする代わりに決まった本文にする）。録音ボタンと録音の画面は、いちばん小さい Apple Watch SE 3（40mm）に
/// スクロールせずに収まるかを確かめる（`scripts/ui-test.sh` が選ぶ）
final class WatchRecordingTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    /// 録音ボタンの値（iPhone で記入になっていない録音の数）が `condition` を満たすまで待つ
    @MainActor
    private func waitForUnsettled(
        _ record: XCUIElement, _ condition: String, timeout: TimeInterval = 20, file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let met = expectation(for: NSPredicate(format: condition), evaluatedWith: record)
        XCTAssertEqual(
            XCTWaiter().wait(for: [met], timeout: timeout), .completed,
            "録音ボタンの値が \(condition) にならない: \(String(describing: record.value))", file: file, line: line)
    }

    /// ジャーナル中は録音ボタンをジャーナルの色にし、SE 3 に収まる。押すと録音の画面（残り秒と ✓ と ×）になり、
    /// 録音しているあいだもタイマーは裏で進む。✓ で送った録音は iPhone で記入になり、記入になっていない録音として残らない
    @MainActor
    func testRecordsInJournalAndSends() {
        // 集中の7分と30秒
        let app = launchWatch(phone: "stub", environment: ["NANAICHI_WATCH_PHONE_STARTED_AGO": String(7 * 60 + 30)])
        tapWhenEnabled(app.buttons["timer.start"])
        waitFor(app, "timer.phase", toRead: "ジャーナル")
        let record = app.buttons["watch.record"]
        assertIconButton(record, reads: "録音")
        assertFitsOnScreen(app, screenshot: "16-ジャーナル中の録音ボタン")
        let countdown = app.staticTexts["timer.countdown"]
        let before = countdown.label

        record.tap()
        let remaining = app.staticTexts["recording.remaining"]
        XCTAssertTrue(remaining.waitForExistence(timeout: 10), "録音の画面にならない")
        XCTAssertTrue(remaining.label.hasPrefix("残り "), "残り秒が出ない: \(remaining.label)")
        assertIconButton(app.buttons["recording.send"], reads: "録音を送る")
        assertIconButton(app.buttons["recording.discard"], reads: "録音を捨てる")
        XCTAssertFalse(app.buttons["operation.Pause"].exists, "録音の画面に操作のボタンが出ている")
        assertFitsOnScreen(app, screenshot: "17-録音の画面")

        app.buttons["recording.send"].tap()
        XCTAssertTrue(record.waitForExistence(timeout: 10), "送ってもタイマーの画面に戻らない")
        XCTAssertNotEqual(countdown.label, before, "録音しているあいだにタイマーが進んでいない")
        waitForUnsettled(record, "value == nil OR value == ''")
    }

    /// iPhone に届かないあいだも録音でき（操作のボタンは押せない）、録音ボタンに記入になっていない録音の数を出す。
    /// 届くようになると送り直し、iPhone で記入になると数が消える。代わりの iPhone は、録音を送ろうとしてから 20 秒後に届くようになる
    @MainActor
    func testRecordingWhileUnreachableIsSettledWhenReachable() {
        let app = launchWatch(
            phone: "unreachable",
            environment: ["NANAICHI_WATCH_PHONE_STARTS_AFTER": "0", "NANAICHI_WATCH_PHONE_REACHABLE_AFTER_RECORDING": "20"])
        waitFor(app, "timer.phase", toRead: "集中")
        XCTAssertTrue(app.images["watch.unreachable"].exists)
        XCTAssertFalse(app.buttons["operation.Pause"].isEnabled, "iPhone に届かないのに一時停止を押せる")
        let record = app.buttons["watch.record"]
        XCTAssertTrue(record.isEnabled, "iPhone に届かないと録音できない")

        record.tap()
        let send = app.buttons["recording.send"]
        XCTAssertTrue(send.waitForExistence(timeout: 10), "録音の画面にならない")
        send.tap()
        waitForUnsettled(record, "value == '記入になっていない録音 1件'", timeout: 5)
        assertFitsOnScreen(app, screenshot: "18-iPhone に届かないあいだの録音")

        XCTAssertTrue(app.images["watch.unreachable"].waitForNonExistence(timeout: 40), "iPhone に届くようにならない")
        waitForUnsettled(record, "value == nil OR value == ''")
    }

    /// iPhone がセッションを終えたことが Watch に届く前に録音すると、iPhone は記入にせずに断り、Watch に知らせる。
    /// 代わりの iPhone は、Watch で開始したセッションを Watch に知らせずにすぐ終える
    @MainActor
    func testRefusedRecordingIsNotified() {
        let app = launchWatch(phone: "stub", environment: ["NANAICHI_WATCH_PHONE_ENDS_SILENTLY_AFTER": "0"])
        tapWhenEnabled(app.buttons["timer.start"])
        waitFor(app, "timer.phase", toRead: "集中")
        let record = app.buttons["watch.record"]
        record.tap()
        let send = app.buttons["recording.send"]
        XCTAssertTrue(send.waitForExistence(timeout: 10), "録音の画面にならない")
        send.tap()

        // watchOS のアラートは XCUITest の alerts に出ないので、文言で探す
        let notice = app.staticTexts["録音を記入にできませんでした。セッションが終わっていました。"]
        XCTAssertTrue(notice.waitForExistence(timeout: 20), "断られたことを知らせない")
        attachScreenshot(named: "19-断られた録音の知らせ")
        app.buttons["OK"].tap()
        XCTAssertTrue(notice.waitForNonExistence(timeout: 10), "知らせを閉じられない")
        waitForUnsettled(record, "value == nil OR value == ''")
    }

    /// iPhone に届かないあいだに2回録音し、届いたあと2回とも断られると、知らせを1つずつ2回出す。
    /// 代わりの iPhone は、始めたセッションを Watch に知らせずにすぐ終え（1つ目はセッションが終わっていたと断る）、
    /// 2つ目は言葉がなかったことにし（言葉を聞き取れなかったと断る）、録音を送ろうとしてから 20 秒後に届くようになる
    @MainActor
    func testTwoRefusedRecordingsAreNotifiedOneByOne() {
        let app = launchWatch(
            phone: "unreachable",
            environment: [
                "NANAICHI_WATCH_PHONE_STARTS_AFTER": "0", "NANAICHI_WATCH_PHONE_ENDS_SILENTLY_AFTER": "0",
                "NANAICHI_WATCH_PHONE_REACHABLE_AFTER_RECORDING": "20", "NANAICHI_WATCH_PHONE_HEARS_ONLY_FIRST": "1",
            ])
        waitFor(app, "timer.phase", toRead: "集中")
        let record = app.buttons["watch.record"]
        let send = app.buttons["recording.send"]
        for _ in 0..<2 {
            record.tap()
            XCTAssertTrue(send.waitForExistence(timeout: 10), "録音の画面にならない")
            send.tap()
            XCTAssertTrue(record.waitForExistence(timeout: 10), "送ってもタイマーの画面に戻らない")
        }
        waitForUnsettled(record, "value == '記入になっていない録音 2件'", timeout: 5)

        let ended = app.staticTexts["録音を記入にできませんでした。セッションが終わっていました。"]
        let unheard = app.staticTexts["録音を記入にできませんでした。言葉を聞き取れませんでした。"]
        XCTAssertTrue(ended.waitForExistence(timeout: 40), "1つ目の断られた知らせが出ない")
        app.buttons["OK"].tap()
        XCTAssertTrue(unheard.waitForExistence(timeout: 10), "2つ目の断られた知らせが出ない")
        XCTAssertFalse(ended.exists, "1つ目の知らせが閉じない")
        attachScreenshot(named: "21-2つ目の断られた録音の知らせ")
        app.buttons["OK"].tap()
        XCTAssertTrue(unheard.waitForNonExistence(timeout: 10), "2つ目の知らせを閉じられない")
        waitForUnsettled(record, "value == nil OR value == ''")
    }

    /// 操作の失敗と断られた録音の知らせが重なっても、出している知らせに割り込まず、閉じたあとにもう1つを出す。
    /// 代わりの iPhone は、始めたセッションを Watch に知らせずにすぐ終え、届いた録音を2秒待ってから書く。Watch は終わった
    /// セッションを出したまま録音を送り、すぐに一時停止を押す（iPhone が断る）。どちらの知らせが先に出てもよい
    @MainActor
    func testOperationErrorAndRefusedRecordingDoNotInterrupt() {
        let app = launchWatch(
            phone: "stub",
            environment: ["NANAICHI_WATCH_PHONE_ENDS_SILENTLY_AFTER": "0", "NANAICHI_WATCH_PHONE_SETTLES_AFTER": "2"])
        tapWhenEnabled(app.buttons["timer.start"])
        waitFor(app, "timer.phase", toRead: "集中")
        app.buttons["watch.record"].tap()
        let send = app.buttons["recording.send"]
        XCTAssertTrue(send.waitForExistence(timeout: 10), "録音の画面にならない")
        send.tap()
        tapWhenEnabled(app.buttons["operation.Pause"])

        let refusedText = "録音を記入にできませんでした。セッションが終わっていました。"
        let failedLabel = "label BEGINSWITH '操作できませんでした' OR label BEGINSWITH 'Watch の表示が古く'"
        let refused = app.staticTexts[refusedText]
        let failed = app.staticTexts.matching(NSPredicate(format: failedLabel)).firstMatch
        let either = app.staticTexts.matching(NSPredicate(format: "label == %@ OR \(failedLabel)", refusedText)).firstMatch
        XCTAssertTrue(either.waitForExistence(timeout: 20), "知らせが出ない")
        let (shown, waiting) = refused.exists ? (refused, failed) : (failed, refused)
        // 代わりの iPhone が録音を書き終えるまでの2秒を過ぎても、もう1つの知らせは割り込まない
        XCTAssertFalse(waiting.waitForExistence(timeout: 5), "出している知らせに、もう1つの知らせが割り込んだ")
        XCTAssertTrue(shown.exists, "出していた知らせが消えた")
        attachScreenshot(named: "22-操作の失敗と断られた録音が重なった")
        app.buttons["OK"].tap()
        XCTAssertTrue(waiting.waitForExistence(timeout: 10), "閉じたあとに、もう1つの知らせが出ない")
        XCTAssertFalse(shown.exists, "1つ目の知らせが閉じない")
        app.buttons["OK"].tap()
        XCTAssertTrue(waiting.waitForNonExistence(timeout: 10), "2つ目の知らせを閉じられない")
    }

    /// マイクの使用を断られていたら、録音ボタンを押したときに設定で許可するよう知らせ、録音の画面にしない
    @MainActor
    func testMicrophoneDeniedIsNotified() {
        let app = launchWatch(phone: "stub", environment: ["NANAICHI_WATCH_MIC": "denied"])
        tapWhenEnabled(app.buttons["timer.start"])
        waitFor(app, "timer.phase", toRead: "集中")
        app.buttons["watch.record"].tap()

        let notice = app.staticTexts[
            "マイクが許可されていません。Watch の設定の「プライバシーとセキュリティ」>「マイク」で nanaichi を許可してください。"]
        XCTAssertTrue(notice.waitForExistence(timeout: 10), "マイクを許可するよう知らせない")
        XCTAssertFalse(app.staticTexts["recording.remaining"].exists, "マイクを使えないのに録音の画面になる")
        attachScreenshot(named: "20-マイクが許可されていない")
    }

    /// × で捨てた録音は送らず、記入になっていない録音に数えない。録音は決めた秒数で自動で止めて送る
    /// （60 秒の代わりに 3 秒にする）。iPhone に届かないので、送った録音は数に残る
    @MainActor
    func testDiscardAndAutoSend() {
        let app = launchWatch(
            phone: "unreachable",
            environment: ["NANAICHI_WATCH_PHONE_STARTS_AFTER": "0", "NANAICHI_WATCH_RECORDING_LIMIT": "3"])
        waitFor(app, "timer.phase", toRead: "集中")
        let record = app.buttons["watch.record"]

        record.tap()
        let discard = app.buttons["recording.discard"]
        XCTAssertTrue(discard.waitForExistence(timeout: 10), "録音の画面にならない")
        discard.tap()
        XCTAssertTrue(record.waitForExistence(timeout: 10), "捨ててもタイマーの画面に戻らない")
        waitForUnsettled(record, "value == nil OR value == ''", timeout: 2)

        record.tap()
        let remaining = app.staticTexts["recording.remaining"]
        XCTAssertTrue(remaining.waitForExistence(timeout: 10), "録音の画面にならない")
        XCTAssertTrue(remaining.waitForNonExistence(timeout: 10), "決めた秒数で止まらない")
        waitForUnsettled(record, "value == '記入になっていない録音 1件'", timeout: 5)
    }
}
