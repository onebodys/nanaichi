import XCTest

/// iPhone のタイマーの画面が、どの状態でもスクロールせずに収まる（Issue #121）。アカウントの画面のログインのボタンの形もここで確かめる（Issue #159）。
///
/// いちばん小さい iPhone SE（`sh scripts/ui-test.sh iphone-se`）と iPhone 17 で流し、状態ごとに画面を撮る。
/// 動いているフェーズ（集中・ジャーナル・休憩）は時計を遅くして確かめ、確かめる間に終わらないようにする。
/// フェーズが終わるのを待つときだけ、時計を速めて開き直す。CI のランナーは操作にも画面を読むのにも時間がかかる
final class PhoneLayoutTests: XCTestCase {
    private let database = "uitest-phone-layout.sqlite"
    /// フェーズが終わるのを待つときの速さ。集中は42秒、ジャーナルは6秒
    private let fast = 10.0
    /// 動いているフェーズを確かめるときの速さ。集中は5分50秒、ジャーナルは50秒、休憩は4分10秒
    private let slow = 1.2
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

    /// アプリを終了し、時計の速さを `scale` に替えて開き直す。記録した時刻より前に戻らないよう、今の時刻から続ける。
    /// `skippingTo` を渡せば、時計をその時刻（ミリ秒）まで進めてから続ける
    @MainActor
    private func relaunch(
        _ app: XCUIApplication, scale: Double, skippingTo skipped: Double? = nil, manualAdvance: String,
        until change: (XCUIApplication) -> ScreenChange
    ) -> XCUIApplication {
        app.terminate()
        let real = realNow()
        clock = ScaledClock(reading: max(skipped ?? 0, clock.now(at: real)), at: real, scale: scale)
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
        clock = ScaledClock(origin: realNow(), scale: slow)
        var app = application(resetting: true, manualAdvance: "FocusToJournal")
        launch(app, until: .appears(app.buttons["timer.start"], failure: "ホームが開かない"))
        assertFits(app, ["timer.start", "timer.countdown"], named: "L01-開始前")
        XCTAssertFalse(app.buttons["toolbar.journal"].isEnabled, "セッションの外で記入のシートを開ける")

        tap(app.buttons["timer.start"], until: .reads(app, "timer.phase", "集中"), failsOn: timerError(app))
        allowNotificationsIfAsked()
        assertFits(app, inSession + ["timer.countdown"], named: "L02-集中")
        assertSameShape(app, main: "operation.Pause", others: ["operation.Abort", "operation.End"])

        tap(
            app.buttons["operation.Pause"], until: .appears(app.staticTexts["timer.paused"], failure: "一時停止にならない"),
            failsOn: timerError(app))
        assertFits(app, inSession + ["timer.countdown", "timer.paused"], named: "L03-一時停止中")
        assertSameShape(app, main: "operation.Resume", others: ["operation.Abort", "operation.End"])

        tap(app.buttons["operation.Abort"], until: .reads(app, "timer.phase", "待機"), failsOn: timerError(app))
        assertFits(app, inSession + ["timer.idle"], named: "L04-待機")
        tap(app.buttons["operation.RestartFocus"], until: .reads(app, "timer.phase", "集中"), failsOn: timerError(app))

        app = relaunch(app, scale: fast, manualAdvance: "FocusToJournal") {
            .reads($0, "timer.phase", "集中")
        }
        waitFor(app, "timer.phase", toRead: "切り替え待ち", timeout: 7 * 60 / fast + 20)
        assertFits(app, inSession + ["timer.countdown"], named: "L05-切り替え待ち（ジャーナルの前）")

        // ジャーナルに入ると記入のシートが開いてキーボードが出る。閉じるとジャーナルのタイマーが見え、鉛筆のボタンからまた開ける
        app = relaunch(app, scale: slow, manualAdvance: "FocusToJournal,JournalToFocus") {
            .appears($0.buttons["operation.Advance"], failure: "開き直すと切り替え待ちが出ない")
        }
        let body = app.textViews["journal.body"]
        tap(app.buttons["operation.Advance"], until: .appears(body, failure: "ジャーナルに入っても記入のシートが開かない"))
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "記入のシートが開いてもキーボードが出ない")
        waitFor(app, "journal.phase", toRead: "ジャーナル")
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
        assertSameShape(app, main: "operation.Advance", others: ["operation.SkipBreak", "operation.End"])

        app = relaunch(app, scale: slow, manualAdvance: "JournalToBreak") {
            .appears($0.buttons["operation.Advance"], failure: "開き直すと切り替え待ちが出ない")
        }
        tap(app.buttons["operation.Advance"], until: .reads(app, "timer.phase", "休憩"), failsOn: timerError(app))
        assertFits(app, inSession + ["timer.countdown"], named: "L09-休憩")
        assertSameShape(app, main: "operation.SkipBreak", others: ["operation.Pause", "operation.End"])
        tap(
            app.buttons["operation.Pause"], until: .appears(app.staticTexts["timer.paused"], failure: "一時停止にならない"),
            failsOn: timerError(app))
        assertFits(app, inSession + ["timer.countdown", "timer.paused"], named: "L10-休憩（一時停止中）")
        assertSameShape(app, main: "operation.Resume", others: ["operation.SkipBreak", "operation.End"])

        tap(
            app.buttons["operation.End"], until: .appears(app.staticTexts["summary.title"], failure: "まとめが出ない"),
            failsOn: timerError(app))
        assertFits(app, ["summary.title", "summary", "timer.start"], named: "L11-セッションのまとめ")
    }

    /// アカウントの画面を開いている間にジャーナルのフェーズに入ると、記入のシートは開かず、アカウントの画面を閉じ終えてから
    /// 開く（シートは1つずつしか出せない）。閉じても、鉛筆のボタンからまた開ける
    @MainActor
    func testJournalSheetOpensAfterTheAccountScreenCloses() throws {
        clock = ScaledClock(origin: realNow(), scale: slow)
        var app = application(resetting: true, manualAdvance: "")
        launch(app, until: .appears(app.buttons["timer.start"], failure: "ホームが開かない"))
        let pressed = clock.now(at: realNow())
        tap(app.buttons["timer.start"], until: .reads(app, "timer.phase", "集中"), failsOn: timerError(app))
        allowNotificationsIfAsked()
        let started = clock.now(at: realNow())

        // セッションを始めたのは pressed から started のあいだ。集中が残り40秒ほどになるまで時計を進めて開き直し、
        // ジャーナルに入る前にアカウントの画面を開く
        let focus = 7 * 60 * 1000.0
        app = relaunch(app, scale: slow, skippingTo: pressed + focus - 40_000, manualAdvance: "") {
            .reads($0, "timer.phase", "集中")
        }
        tap(app.buttons["toolbar.account"], until: .appears(app.buttons["account.close"], failure: "アカウントの画面が開かない"))
        let journalStarted = started + focus + 5000
        waitFor(
            .holds({ self.clock.now(at: realNow()) >= journalStarted }, failure: { "ジャーナルに入る時刻にならない" }),
            timeout: (journalStarted - clock.now(at: realNow())) / clock.scale / 1000 + 10)
        XCTAssertFalse(app.textViews["journal.body"].exists, "アカウントの画面の上に記入のシートが出る")

        let body = app.textViews["journal.body"]
        tap(app.buttons["account.close"], until: .disappears(app.buttons["account.close"], failure: "アカウントの画面が閉じない"))
        XCTAssertTrue(body.waitForExistence(timeout: 10), "アカウントの画面を閉じても記入のシートが開かない")
        waitFor(app, "journal.phase", toRead: "ジャーナル")
        attachScreenshot(named: "L12-アカウントの画面を閉じたあとに開いた記入のシート")
        tap(app.buttons["journal.close"], until: .disappears(body, failure: "記入のシートが閉じない"))
        tap(app.buttons["toolbar.journal"], until: .appears(body, failure: "鉛筆のボタンで記入のシートが開かない"))
    }

    /// アカウントの画面（ログインしていない）で、Apple と Google のログインのボタンが同じ高さ・同じ幅で別々の行に並び、
    /// あいだの余白がほかの行より広くない（Issue #159）。SE と iPhone 17 の両方で撮る
    @MainActor
    func testSignInButtonsHaveTheSameShape() throws {
        clock = ScaledClock(origin: realNow(), scale: slow)
        let app = application(resetting: true, manualAdvance: "")
        launch(app, until: .appears(app.buttons["timer.start"], failure: "ホームが開かない"))
        tap(app.buttons["toolbar.account"], until: .appears(app.buttons["account.close"], failure: "アカウントの画面が開かない"))
        XCTAssertTrue(app.buttons["account.signIn"].waitForExistence(timeout: 5), "ログインのボタンがない")
        assertFits(app, ["account.signIn.apple", "account.signIn"], named: "L13-アカウント（ログインのボタン）")

        guard let root = try? app.snapshot() else { return XCTFail("画面の階層を写せない") }
        let elements = descendantsOf(root)
        guard let apple = elements.first(where: { $0.identifier == "account.signIn.apple" })?.frame,
            let google = elements.first(where: { $0.identifier == "account.signIn" })?.frame
        else { return XCTFail("ログインのボタンが出ない") }
        XCTAssertEqual(apple.height, google.height, accuracy: 1, "ログインのボタンの高さがそろわない: Apple \(apple)、Google \(google)")
        XCTAssertEqual(apple.width, google.width, accuracy: 1, "ログインのボタンの幅がそろわない: Apple \(apple)、Google \(google)")
        XCTAssertEqual(apple.minX, google.minX, accuracy: 1, "ログインのボタンの左端がそろわない: Apple \(apple)、Google \(google)")
        // XCUITest が読む枠は Form の行（ボタンと行の上下の余白）。別々の行にあり（重ならず Apple が上）、
        // 行は 44pt のボタンに余白を足して 64pt 以下（2つのボタンのあいだを詰め、ほかの行より広くしない。前は 74pt と 88pt）
        XCTAssertGreaterThanOrEqual(google.minY, apple.maxY - 1, "ログインのボタンが同じ行にある: Apple \(apple)、Google \(google)")
        XCTAssertLessThanOrEqual(apple.height, 64, "ログインのボタンの行が高く、あいだの余白が広い: Apple \(apple)、Google \(google)")
    }

    /// セッション中にいつも出るもの。操作のボタンは `assertFits` がその場にあるものを数える
    private let inSession = ["timer.phase", "timer.position", "timer.round", "timer.session"]

    /// 画面を撮り、識別子 `identifiers` の要素と、その場にある操作のボタンが、どれもナビゲーションバーの下から
    /// 画面の下までに収まっている（スクロールしないと見えないものがない）ことを確かめる。刻みごとに描き直す画面では、
    /// 要素を1つずつ探すたびに落ち着くのを待って時間がかかるので、画面の階層を一度に写してから読む
    @MainActor
    private func assertFits(
        _ app: XCUIApplication, _ identifiers: [String], named name: String, file: StaticString = #filePath,
        line: UInt = #line
    ) {
        attachScreenshot(named: name)
        guard let root = try? app.snapshot() else {
            XCTFail("\(name): 画面の階層を写せない", file: file, line: line)
            return
        }
        let elements = descendantsOf(root)
        let screen = root.frame
        let top = elements.first { $0.elementType == .navigationBar }?.frame.maxY ?? screen.minY
        let operations = elements.filter { $0.elementType == .button && $0.identifier.hasPrefix("operation.") }
        XCTAssertFalse(operations.isEmpty && identifiers.contains("timer.phase"), "\(name): 操作のボタンが出ない", file: file, line: line)
        var checked = operations
        for identifier in identifiers {
            guard let element = elements.first(where: { $0.identifier == identifier }) else {
                XCTFail("\(name): \(identifier) が出ない", file: file, line: line)
                continue
            }
            checked.append(element)
        }
        for element in checked {
            let frame = element.frame
            XCTAssertTrue(
                frame.minY >= top && frame.maxY <= screen.maxY && frame.minX >= screen.minX && frame.maxX <= screen.maxX,
                "\(name): \(element.identifier) が画面に収まらない（\(frame)、画面 \(screen)、ナビゲーションバーの下 \(top)）",
                file: file, line: line)
        }
    }

    /// 識別子 `others` の操作のボタンがどれも同じ形で、主な操作のボタン `main` より小さい
    @MainActor
    private func assertSameShape(
        _ app: XCUIApplication, main: String, others: [String], file: StaticString = #filePath, line: UInt = #line
    ) {
        guard let root = try? app.snapshot() else {
            XCTFail("画面の階層を写せない", file: file, line: line)
            return
        }
        let elements = descendantsOf(root)
        func size(_ identifier: String) -> CGSize? { elements.first { $0.identifier == identifier }?.frame.size }
        guard let mainSize = size(main) else {
            XCTFail("\(main) が出ない", file: file, line: line)
            return
        }
        let sizes = others.compactMap(size)
        XCTAssertEqual(sizes.count, others.count, "ほかの操作のボタンが出ない: \(others)", file: file, line: line)
        for other in sizes.dropFirst() {
            XCTAssertEqual(other.width, sizes[0].width, accuracy: 1, "ほかの操作のボタンの幅がそろわない: \(sizes)", file: file, line: line)
            XCTAssertEqual(other.height, sizes[0].height, accuracy: 1, "ほかの操作のボタンの高さがそろわない: \(sizes)", file: file, line: line)
        }
        for other in sizes {
            XCTAssertLessThan(other.height, mainSize.height, "主な操作のボタンより大きい: \(other)", file: file, line: line)
            XCTAssertLessThan(other.width, mainSize.width, "主な操作のボタンより大きい: \(other)", file: file, line: line)
        }
    }
}

/// 画面の階層の要素を、`element` 自身も含めてすべて並べる
@MainActor
private func descendantsOf(_ element: any XCUIElementSnapshot) -> [any XCUIElementSnapshot] {
    [element] + element.children.flatMap(descendantsOf)
}

/// 起動するアプリの時計（`NANAICHI_TIME_SCALE` と `NANAICHI_TIME_ORIGIN`、`AppClock.scaled`）。
/// 速さ `scale`、起点 `origin` の時計は、実際の時刻 t（UNIX エポックからのミリ秒）に origin + (t − origin) × scale を指す
private struct ScaledClock {
    let origin: Double
    let scale: Double

    init(origin: Double, scale: Double) {
        self.origin = origin
        self.scale = scale
    }

    /// 実際の時刻 `real` に時刻 `domain` を指し、そこから速さ `scale` で進む時計（速さは 1 以外）。
    /// o + (real − o) × scale = domain を o について解く
    init(reading domain: Double, at real: Double, scale: Double) {
        self.init(origin: (domain - real * scale) / (1 - scale), scale: scale)
    }

    func now(at real: Double) -> Double { origin + (real - origin) * scale }
}

private func realNow() -> Double { Date().timeIntervalSince1970 * 1000 }
