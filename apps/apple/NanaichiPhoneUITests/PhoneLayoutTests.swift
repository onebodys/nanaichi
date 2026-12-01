import XCTest

/// iPhone のタイマーの画面が、どの状態でもスクロールせずに収まる（Issue #121）。
///
/// いちばん小さい iPhone SE（`sh scripts/ui-test.sh iphone-se`）と iPhone 17 で流し、状態ごとに画面を撮る。
/// 集中・切り替え待ちは時計を速めて待ち、ジャーナルと休憩は時計を遅くして開き直し、確かめる間に終わらないようにする
final class PhoneLayoutTests: XCTestCase {
    private let database = "uitest-phone-layout.sqlite"
    /// 時計を速めて待つときの速さ。集中は21秒、ジャーナルは3秒
    private let fast = 20.0
    /// ジャーナルと休憩を確かめるときの速さ。ジャーナルは30秒、休憩は2分30秒
    private let slow = 2.0
    private var clock = ScaledClock(origin: 0, scale: 1)

    override func setUp() {
        continueAfterFailure = false
        allowNotificationsWhenTheyInterrupt()
    }

    /// 時計 `clock` で起動するアプリ。`manualAdvance` は手動にするフェーズの切り替わり
    @MainActor
    private func application(resetting reset: Bool, manualAdvance: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment = [
            "NANAICHI_TIME_SCALE": String(clock.scale), "NANAICHI_TIME_ORIGIN": String(Int64(clock.origin)),
            "NANAICHI_DATABASE": database, "NANAICHI_RESET_DATABASE": reset ? "1" : "0",
            "NANAICHI_RESET_DEFAULTS": reset ? "1" : "0", "NANAICHI_APPEARANCE": "Light",
            "NANAICHI_MANUAL_ADVANCE": manualAdvance,
        ]
        return app
    }

    /// アプリを終了し、時計の速さを `scale` に替えて開き直す。記録した時刻より前に戻らないよう、今の時刻から続ける
    @MainActor
    private func relaunch(
        _ app: XCUIApplication, scale: Double, manualAdvance: String, until change: (XCUIApplication) -> ScreenChange
    ) -> XCUIApplication {
        app.terminate()
        clock = clock.continuing(at: realNow(), scale: scale)
        let next = application(resetting: false, manualAdvance: manualAdvance)
        launch(next, until: change(next))
        return next
    }

    @MainActor
    private func timerError(_ app: XCUIApplication) -> [XCUIElement] { [app.staticTexts["timer.error"]] }

    @MainActor
    func testEveryStateFitsTheScreen() throws {
        // 1セット目は集中のあと（ジャーナルの前）とジャーナルのあとで止め、時計を遅くしてからジャーナルに入る。
        // 2セット目からは止めずに進め、休憩の前でだけ止める
        clock = ScaledClock(origin: realNow(), scale: fast)
        var app = application(resetting: true, manualAdvance: "FocusToJournal")
        launch(app, until: .appears(app.buttons["timer.start"], failure: "ホームが開かない"))
        assertFits(app, ["timer.start", "timer.countdown"], named: "L01-開始前")
        XCTAssertFalse(app.buttons["toolbar.journal"].isEnabled, "セッションの外で記入のシートを開ける")

        tap(app.buttons["timer.start"], until: .reads(app, "timer.phase", "集中"), failsOn: timerError(app))
        allowNotificationsIfAsked()
        assertFits(app, inSession + ["timer.countdown"], named: "L02-集中")
        assertSameShape(main: app.buttons["operation.Pause"], others: [app.buttons["operation.Abort"], app.buttons["operation.End"]])

        tap(
            app.buttons["operation.Pause"], until: .appears(app.staticTexts["timer.paused"], failure: "一時停止にならない"),
            failsOn: timerError(app))
        assertFits(app, inSession + ["timer.countdown", "timer.paused"], named: "L03-一時停止中")
        tap(
            app.buttons["operation.Resume"], until: .disappears(app.staticTexts["timer.paused"], failure: "再開しない"),
            failsOn: timerError(app))

        tap(app.buttons["operation.Abort"], until: .reads(app, "timer.phase", "待機"), failsOn: timerError(app))
        assertFits(app, inSession + ["timer.idle"], named: "L04-待機")
        tap(app.buttons["operation.RestartFocus"], until: .reads(app, "timer.phase", "集中"), failsOn: timerError(app))

        waitFor(app, "timer.phase", toRead: "切り替え待ち", timeout: 7 * 60 / fast + 20)
        assertFits(app, inSession + ["timer.countdown"], named: "L05-切り替え待ち（ジャーナルの前）")

        // ジャーナルに入ると記入のシートが開いてキーボードが出る。閉じるとジャーナルのタイマーが見え、鉛筆のボタンからまた開ける
        app = relaunch(app, scale: slow, manualAdvance: "FocusToJournal,JournalToFocus") {
            .appears($0.buttons["operation.Advance"], failure: "開き直すと切り替え待ちが出ない")
        }
        let body = app.textViews["journal.body"]
        tap(app.buttons["operation.Advance"], until: .appears(body, failure: "ジャーナルに入っても記入のシートが開かない"))
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "記入のシートが開いてもキーボードが出ない")
        attachScreenshot(named: "L06-記入のシート")
        tap(app.buttons["journal.close"], until: .disappears(body, failure: "記入のシートが閉じない"))
        waitFor(app, "timer.phase", toRead: "ジャーナル")
        assertFits(app, inSession + ["timer.countdown"], named: "L07-ジャーナル")
        tap(app.buttons["toolbar.journal"], until: .appears(body, failure: "鉛筆のボタンで記入のシートが開かない"))
        tap(app.buttons["journal.close"], until: .disappears(body, failure: "記入のシートが閉じない"))
        waitFor(app, "timer.phase", toRead: "切り替え待ち", timeout: 60 / slow + 20)

        // 2セット目と3セットのジャーナルでもシートが開くので閉じ、休憩の前の切り替え待ちまで進める
        app = relaunch(app, scale: fast, manualAdvance: "JournalToBreak") {
            .reads($0, "timer.phase", "集中")
        }
        for set in [2, 3] {
            XCTAssertTrue(
                app.buttons["journal.close"].waitForExistence(timeout: 7 * 60 / fast + 20), "\(set)セット目のジャーナルでシートが開かない")
            tap(app.buttons["journal.close"], until: .disappears(body, failure: "記入のシートが閉じない"))
        }
        waitFor(app, "timer.phase", toRead: "切り替え待ち", timeout: 60 / fast + 20)
        assertFits(app, inSession + ["timer.countdown"], named: "L08-切り替え待ち（休憩の前）")

        app = relaunch(app, scale: slow, manualAdvance: "JournalToBreak") {
            .appears($0.buttons["operation.Advance"], failure: "開き直すと切り替え待ちが出ない")
        }
        tap(app.buttons["operation.Advance"], until: .reads(app, "timer.phase", "休憩"), failsOn: timerError(app))
        assertFits(app, inSession + ["timer.countdown"], named: "L09-休憩")
        tap(
            app.buttons["operation.Pause"], until: .appears(app.staticTexts["timer.paused"], failure: "一時停止にならない"),
            failsOn: timerError(app))
        assertFits(app, inSession + ["timer.countdown", "timer.paused"], named: "L10-休憩（一時停止中）")

        tap(
            app.buttons["operation.End"], until: .appears(app.staticTexts["summary.title"], failure: "まとめが出ない"),
            failsOn: timerError(app))
        assertFits(app, ["summary.title", "summary", "timer.start"], named: "L11-セッションのまとめ")
    }

    /// セッション中にいつも出るもの。操作のボタンは `assertFits` がその場にあるものを数える
    private let inSession = ["timer.phase", "timer.position", "timer.round", "timer.session"]

    /// 画面を撮り、識別子 `identifiers` の要素と、その場にある操作のボタンが、どれもナビゲーションバーの下から
    /// 画面の下までに収まっている（スクロールしないと見えないものがない）ことを確かめる
    @MainActor
    private func assertFits(
        _ app: XCUIApplication, _ identifiers: [String], named name: String, file: StaticString = #filePath,
        line: UInt = #line
    ) {
        attachScreenshot(named: name)
        let screen = app.windows.firstMatch.frame
        let top = app.navigationBars.firstMatch.frame.maxY
        let operations = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "operation."))
            .allElementsBoundByIndex
        let elements = identifiers.map { app.descendants(matching: .any).matching(identifier: $0).firstMatch } + operations
        for element in elements {
            guard element.exists else {
                XCTFail("\(name): \(element) が出ない", file: file, line: line)
                continue
            }
            let frame = element.frame
            XCTAssertTrue(
                frame.minY >= top && frame.maxY <= screen.maxY && frame.minX >= screen.minX && frame.maxX <= screen.maxX,
                "\(name): \(element.identifier) が画面に収まらない（\(frame)、画面 \(screen)、ナビゲーションバーの下 \(top)）",
                file: file, line: line)
        }
    }

    /// 主な操作のボタンより小さく、ほかの操作のボタンはどれも同じ形
    @MainActor
    private func assertSameShape(
        main: XCUIElement, others: [XCUIElement], file: StaticString = #filePath, line: UInt = #line
    ) {
        let sizes = others.map(\.frame.size)
        for size in sizes.dropFirst() {
            XCTAssertEqual(size.width, sizes[0].width, accuracy: 1, "ほかの操作のボタンの幅がそろわない: \(sizes)", file: file, line: line)
            XCTAssertEqual(size.height, sizes[0].height, accuracy: 1, "ほかの操作のボタンの高さがそろわない: \(sizes)", file: file, line: line)
        }
        for size in sizes {
            XCTAssertLessThan(size.height, main.frame.height, "主な操作のボタンより大きい: \(size)", file: file, line: line)
            XCTAssertLessThan(size.width, main.frame.width, "主な操作のボタンより大きい: \(size)", file: file, line: line)
        }
    }
}

/// 起動するアプリの時計（`NANAICHI_TIME_SCALE` と `NANAICHI_TIME_ORIGIN`、`AppClock.scaled`）。
/// 速さ `scale`、起点 `origin` の時計は、実際の時刻 t（UNIX エポックからのミリ秒）に origin + (t − origin) × scale を指す
private struct ScaledClock {
    let origin: Double
    let scale: Double

    func now(at real: Double) -> Double { origin + (real - origin) * scale }

    /// 実際の時刻 `real` にこの時計が指す時刻から続けて、速さ `scale` で進む時計（速さは 1 以外）。
    /// o′ + (real − o′) × s′ = now(real) を o′ について解く
    func continuing(at real: Double, scale newScale: Double) -> ScaledClock {
        ScaledClock(origin: (now(at: real) - real * newScale) / (1 - newScale), scale: newScale)
    }
}

private func realNow() -> Double { Date().timeIntervalSince1970 * 1000 }
