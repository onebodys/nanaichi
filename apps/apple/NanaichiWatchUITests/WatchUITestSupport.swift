import XCTest

/// Watch の UI テストに共通の起動と確かめ方（`WatchTimerTests`・`WatchRecordingTests`）
extension XCTestCase {
    /// Watch のアプリを iPhone の代わり（`StubPhoneLink`）につないで起動し、代わりの iPhone の様子が届くまで待つ。
    /// `phone` は `stub`（届く）か `unreachable`（届かない）、`environment` はそのほかの起動の環境変数
    @MainActor
    func launchWatch(phone: String, environment: [String: String] = [:]) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment = environment.merging(["NANAICHI_WATCH_PHONE": phone]) { _, phone in phone }
        app.launch()
        // iPhone の代わりのスナップショットが届くと、開始のボタンかフェーズが出る（読み込み中でなくなる）。CI のシミュレーターでは、
        // 起動してからここまでに 10 秒を超えることがある
        let start = app.buttons["timer.start"]
        let phase = app.staticTexts["timer.phase"]
        let deadline = Date().addingTimeInterval(30)
        while !start.exists, !phase.exists, Date() < deadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        }
        XCTAssertTrue(start.exists || phase.exists, "起動してから iPhone の代わりの様子が届かない")
        return app
    }

    /// 識別子 `identifier` の文字が `label` になるまで待つ
    @MainActor
    func waitFor(
        _ app: XCUIApplication, _ identifier: String, toRead label: String, timeout: TimeInterval = 10,
        file: StaticString = #filePath, line: UInt = #line
    ) {
        let element = app.staticTexts.matching(
            NSPredicate(format: "identifier == %@ AND (label == %@ OR value == %@)", identifier, label, label)
        ).firstMatch
        XCTAssertTrue(
            element.waitForExistence(timeout: timeout), "\(identifier) が「\(label)」にならない", file: file, line: line)
    }

    /// スクロールする場所がなく、文字・記号・ボタンがどれも大きさを持って画面の中に収まり、互いに重ならない。
    /// 撮った画面を `name` で残す
    @MainActor
    func assertFitsOnScreen(
        _ app: XCUIApplication, screenshot name: String, file: StaticString = #filePath, line: UInt = #line
    ) {
        XCTAssertEqual(app.scrollViews.count, 0, "スクロールする場所がある", file: file, line: line)
        let screen = app.windows.firstMatch.frame
        let elements = [app.staticTexts, app.images, app.buttons].flatMap(\.allElementsBoundByIndex).filter(\.exists)
        for element in elements {
            XCTAssertFalse(
                element.frame.isEmpty, "\(element.identifier)（\(element.label)）に大きさがない", file: file, line: line)
            XCTAssertTrue(
                screen.contains(element.frame),
                "\(element.identifier)（\(element.label)）が画面 \(screen) からはみ出す: \(element.frame)",
                file: file, line: line)
        }
        for (index, element) in elements.enumerated() {
            for other in elements[(index + 1)...] {
                let overlap = element.frame.intersection(other.frame)
                XCTAssertFalse(
                    overlap.width > 0.5 && overlap.height > 0.5,
                    "\(element.identifier)（\(element.label)）と \(other.identifier)（\(other.label)）が重なる",
                    file: file, line: line)
            }
        }
        attachScreenshot(named: name)
    }

    /// ボタンが押せるようになるまで待つ。Watch は iPhone に届いて今の様子を確かめ終えるまで、ボタンを押せなくする
    @MainActor
    func waitUntilEnabled(_ button: XCUIElement) {
        wait(for: [expectation(for: NSPredicate(format: "isEnabled == true"), evaluatedWith: button)], timeout: 20)
    }

    /// ボタンが押せるようになるまで待って押す
    @MainActor
    func tapWhenEnabled(_ button: XCUIElement) {
        waitUntilEnabled(button)
        button.tap()
    }

    /// 文言のない操作のボタンで、VoiceOver が GLOSSARY の用語を読む
    @MainActor
    func assertIconButton(
        _ button: XCUIElement, reads term: String, file: StaticString = #filePath, line: UInt = #line
    ) {
        XCTAssertTrue(button.waitForExistence(timeout: 10), "「\(term)」のボタンがない", file: file, line: line)
        XCTAssertEqual(button.label, term, file: file, line: line)
        XCTAssertEqual(button.staticTexts.count, 0, "「\(term)」のボタンに文言が出ている", file: file, line: line)
    }
}
