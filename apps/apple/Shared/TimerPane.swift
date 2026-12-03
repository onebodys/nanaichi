import NanaichiDomain
import NanaichiPresentation
import SwiftUI

/// タイマー（docs/PRODUCT.md「画面」）。カウントダウン、フェーズ、何ラウンド目・何セット目か、
/// ラウンドの進み具合、その状態でできる操作を出す。状態の計算と判断は `TimerModel` とドメインにある
struct TimerPane: View {
    let model: TimerModel
    var layout = TimerLayout.full

    var body: some View {
        VStack(spacing: layout.spacing) {
            switch model.view {
            case .loading:
                ProgressView("読み込み中…")
            case .loadFailed:
                LoadFailedView(reload: model.reload)
            case .noSession:
                NoSessionView(model: model)
            case .inSession(let session, let state, let operations):
                InSessionView(model: model, session: session, state: state, operations: operations)
            case .ended(let session, let ended):
                SessionSummaryView(
                    model: model,
                    summary: SessionSummary.of(
                        session: session, ended: ended, now: model.serverNow, entries: model.endedEntries))
            }
            if let message = model.errorMessage {
                Text(message)
                    .font(.callout)
                    .foregroundStyle(.red)
                    .multilineTextAlignment(.center)
                    .accessibilityIdentifier("timer.error")
            }
        }
        .padding(layout.padding)
        .frame(maxWidth: .infinity, maxHeight: layout.maxHeight)
        .environment(\.timerLayout, layout)
    }
}

/// タイマーの配置（Web の timer-panel.tsx の `TimerLayout`）。`full` は円と大きな数字を出し、
/// `compact` は ToDo の一覧の上に置くため、円を出さずに数字を小さくする（ADR 0027）。
/// `phone` は iPhone と iPad のホーム。スクロールせずに画面の高さに収めるため、円をほかの部品が取った残りの高さに
/// 合わせて縮め、主な操作を大きく1つ、ほかの操作を同じ形の小さいボタンで横に並べる（Issue #121）
enum TimerLayout {
    case full
    case compact
    case phone

    fileprivate var spacing: CGFloat {
        switch self {
        case .full: 20
        case .compact: 12
        case .phone: 16
        }
    }

    fileprivate var padding: CGFloat {
        switch self {
        case .full: 32
        case .compact: 20
        case .phone: 16
        }
    }

    /// 簡略のときは中身の高さだけを取り、残りを ToDo の一覧に回す
    fileprivate var maxHeight: CGFloat? {
        switch self {
        case .full, .phone: .infinity
        case .compact: nil
        }
    }

    fileprivate var countdownSize: CGFloat {
        switch self {
        case .full, .phone: 76
        case .compact: 52
        }
    }
}

/// iPhone の操作のボタンを並べる幅の上限。iPad で画面の幅いっぱいに広げない
private let phoneControlsMaxWidth: CGFloat = 440

extension EnvironmentValues {
    @Entry fileprivate var timerLayout = TimerLayout.full
}

private struct LoadFailedView: View {
    let reload: () -> Void

    var body: some View {
        ContentUnavailableView {
            Label("タイマーを読み込めませんでした", systemImage: "exclamationmark.triangle")
        } actions: {
            Button("読み込み直す", action: reload)
        }
    }
}

// MARK: - 開始前

private struct NoSessionView: View {
    let model: TimerModel

    var body: some View {
        let rhythm = sessionRhythmOf()
        Text("セッションを始める")
            .font(.title3)
            .foregroundStyle(.secondary)
        Dial(ratio: 0, color: PhaseStyle.focus.color, dimmed: true) {
            Countdown(remainingSeconds: rhythm.focusSeconds, dimmed: true)
            Caption(rhythm.set)
        }
        StartButton(title: "開始", model: model)
        Text(rhythm.round)
            .font(.callout)
            .foregroundStyle(.secondary)
    }
}

struct StartButton: View {
    let title: String
    let model: TimerModel
    @Environment(\.timerLayout) private var layout

    var body: some View {
        switch layout {
        case .full, .compact:
            button { Label(title, systemImage: startSymbol).frame(minWidth: 160) }
        case .phone:
            button { Label(title, systemImage: startSymbol).phoneOperationLabel(main: true) }
                .frame(maxWidth: phoneControlsMaxWidth)
        }
    }

    private func button(_ label: () -> some View) -> some View {
        Button(action: model.start, label: label)
            .operationLabelStyle()
            .buttonStyle(.borderedProminent)
            .controlSize(.extraLarge)
            .tint(PhaseStyle.focus.color)
            .disabled(!model.canStart)
            .shortcutHelp("セッションを開始（⌘N）")
            .accessibilityIdentifier("timer.start")
    }
}

// MARK: - セッション中

private struct InSessionView: View {
    let model: TimerModel
    let session: Session
    let state: UnendedTimerState
    let operations: [SessionOperationKind]

    var body: some View {
        VStack(spacing: 8) {
            PhasePill(state: state)
            Text(positionTextOf(state))
                .font(.callout)
                .foregroundStyle(.secondary)
                .accessibilityIdentifier("timer.position")
        }
        body(of: state)
        RoundBar(progress: roundProgressOf(state))
            .accessibilityIdentifier("timer.round")
        OperationButtons(
            model: model, session: session.id, state: state, operations: operations, identifierPrefix: "")
        Text(
            currentSessionTextOf(
                startedAt: session.events.start.event.at, completedSets: state.completedSets,
                timeZone: deviceTimeZone())
        )
        .font(.callout)
        .foregroundStyle(.secondary)
        .monospacedDigit()
        .accessibilityIdentifier("timer.session")
    }

    @ViewBuilder
    private func body(of state: UnendedTimerState) -> some View {
        let style = PhaseStyle.of(state)
        switch state {
        case .idle(let idle):
            let message = idleMessageOf(setNumber: idle.setNumber)
            Dial(ratio: 0, color: style.color, dimmed: true, dashed: true) {
                VStack(spacing: 8) {
                    Text(message.title)
                        .font(.headline)
                        .accessibilityIdentifier("timer.idle")
                    Text(message.body)
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                .padding(.horizontal, 36)
            }
        case .awaitingAdvance(let awaiting):
            Dial(ratio: 1, color: style.color, dimmed: true) {
                Countdown(remainingSeconds: 0, dimmed: false)
                Caption(awaitingTextOf(finished: awaiting.finished, since: awaiting.since, now: model.serverNow))
            }
        case .focus, .journal, .breakTime:
            if let inPhase = state.inPhase {
                let paused: Instant? =
                    switch inPhase.clock {
                    case .paused(let pausedAt): pausedAt
                    case .running: nil
                    }
                Dial(ratio: remainingRatioOf(inPhase), color: style.color, dimmed: paused != nil) {
                    Countdown(remainingSeconds: inPhase.remainingSeconds, dimmed: paused != nil)
                    Caption(
                        paused.map { pausedForTextOf(pausedAt: $0, now: model.serverNow) }
                            ?? upcomingTextOf(upcomingPhaseOf(inPhase)))
                }
            }
        }
    }
}

/// フェーズの名前の札。一時停止中と切り替え待ちは、止まっていることを中抜きの記号で示す
private struct PhasePill: View {
    let state: UnendedTimerState

    private var isPaused: Bool {
        guard case .paused = state.inPhase?.clock else { return false }
        return true
    }

    var body: some View {
        let style = PhaseStyle.of(state)
        HStack(spacing: 6) {
            Image(systemName: isPaused ? "pause.fill" : style.symbol)
                .accessibilityHidden(true)
            Text(stateNameOf(state.kind))
                .accessibilityIdentifier("timer.phase")
            if isPaused {
                Text("· 一時停止中")
                    .accessibilityIdentifier("timer.paused")
            }
        }
        .font(.headline)
        .foregroundStyle(style.color)
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
        .background(style.color.opacity(0.14), in: Capsule())
        .accessibilityElement(children: .contain)
    }
}

/// 残り時間の円。円の中にカウントダウンと説明を重ねる
private struct Dial<Content: View>: View {
    let ratio: Double
    let color: Color
    let dimmed: Bool
    var dashed = false
    @ViewBuilder let content: Content
    @ScaledMetric(relativeTo: .largeTitle) private var size = 300
    @Environment(\.timerLayout) private var layout

    var body: some View {
        switch layout {
        case .full, .phone: dial
        case .compact: VStack(spacing: 4) { content }
        }
    }

    private var dial: some View {
        ZStack {
            Circle()
                .stroke(
                    .quaternary,
                    style: dashed
                        ? StrokeStyle(lineWidth: 4, lineCap: .round, dash: [2, 12]) : StrokeStyle(lineWidth: 8))
            Circle()
                .trim(from: 0, to: ratio)
                .stroke(color.opacity(dimmed ? 0.4 : 1), style: StrokeStyle(lineWidth: 8, lineCap: .round))
                .rotationEffect(.degrees(-90))
                .animation(.linear(duration: 0.25), value: ratio)
            VStack(spacing: 6) { content }
        }
        .modifier(DialFrame(size: size, fitsRemainingHeight: layout == .phone))
        .accessibilityElement(children: .contain)
    }
}

/// 円の大きさ。iPhone では、縦に並ぶほかの部品が取った残りの高さまで縮める（いちばん小さい iPhone SE でも
/// スクロールせずに収める、Issue #121）。ほかは決まった大きさにする
private struct DialFrame: ViewModifier {
    let size: CGFloat
    let fitsRemainingHeight: Bool

    func body(content: Content) -> some View {
        if fitsRemainingHeight {
            content.aspectRatio(1, contentMode: .fit).frame(maxWidth: size, maxHeight: size)
        } else {
            content.frame(width: size, height: size)
        }
    }
}

/// カウントダウン。数字の幅をそろえ、秒が変わっても字がずれないようにする
private struct Countdown: View {
    let remainingSeconds: Int
    let dimmed: Bool
    @Environment(\.timerLayout) private var layout

    var body: some View {
        Text(countdownTextOf(remainingSeconds: remainingSeconds))
            .font(.system(size: layout.countdownSize, weight: .light, design: .rounded))
            .monospacedDigit()
            // iPhone で円が縮んだら、数字も円に収まるまで縮める
            .lineLimit(layout == .phone ? 1 : nil)
            .minimumScaleFactor(layout == .phone ? 0.5 : 1)
            .foregroundStyle(dimmed ? .secondary : .primary)
            .contentTransition(.numericText(countsDown: true))
            .accessibilityLabel(countdownAccessibilityTextOf(remainingSeconds: remainingSeconds))
            .accessibilityIdentifier("timer.countdown")
    }
}

private struct Caption: View {
    let text: String
    @Environment(\.timerLayout) private var layout

    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text)
            .font(.callout)
            .foregroundStyle(.secondary)
            .monospacedDigit()
            // iPhone では円の縁に掛からないよう、1行で円の内側に収まるまで縮める
            .lineLimit(layout == .phone ? 1 : nil)
            .minimumScaleFactor(layout == .phone ? 0.7 : 1)
            .padding(.horizontal, layout == .phone ? 24 : 0)
            .accessibilityIdentifier("timer.caption")
    }
}

/// ラウンドの進み具合（3つのセットと休憩）
struct RoundBar: View {
    let progress: RoundProgress

    var body: some View {
        HStack(spacing: 6) {
            ForEach(progress.sets.indices, id: \.self) { index in
                SegmentBar(segment: progress.sets[index], color: PhaseStyle.focus.color)
                    .frame(width: 44)
            }
            SegmentBar(segment: progress.breakTime, color: PhaseStyle.breakTime.color)
                .frame(width: 22)
                .padding(.leading, 4)
            if let untilBreak = untilBreakTextOf(progress) {
                Text(untilBreak)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(.leading, 8)
            }
        }
        .frame(height: 6)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(untilBreakTextOf(progress) ?? "休憩中")
    }
}

private struct SegmentBar: View {
    let segment: Segment
    let color: Color

    var body: some View {
        let filled: Double =
            switch segment {
            case .done: 1
            case .current(let elapsedRatio): elapsedRatio
            case .pending: 0
            }
        Capsule()
            .fill(.quaternary)
            .overlay(alignment: .leading) {
                GeometryReader { geometry in
                    Capsule().fill(color).frame(width: geometry.size.width * filled)
                }
            }
            .clipShape(Capsule())
    }
}

/// その状態でできる操作のボタン。主な操作を目立たせ、終了は文字だけで最後に置く（`operationButtonsOf`）。
/// メニューバーのパネルにも同じ並びで出す。識別子の頭に `identifierPrefix` を付け、メインのウィンドウのボタンと見分ける。
/// iPhone では `PhoneOperationButtons` の形にする
struct OperationButtons: View {
    let model: TimerModel
    /// 操作を当てるセッション。ボタンを描いたときに出しているもの
    let session: SessionId
    let state: UnendedTimerState
    let operations: [SessionOperationKind]
    let identifierPrefix: String
    @Environment(\.timerLayout) private var layout

    var body: some View {
        let buttons = operationButtonsOf(operations)
        switch layout {
        case .full, .compact:
            // 横に並びきらない幅では、主な操作を1行目に、ほかの操作を2行目に置く
            ViewThatFits(in: .horizontal) {
                row(buttons)
                VStack(spacing: 10) {
                    row(buttons.filter { $0.emphasis == .primary })
                    row(buttons.filter { $0.emphasis != .primary })
                }
            }
            .controlSize(.large)
            .operationLabelStyle()
        case .phone:
            PhoneOperationButtons(
                model: model, session: session, state: state, buttons: buttons, identifierPrefix: identifierPrefix)
        }
    }

    private func row(_ buttons: [OperationButton]) -> some View {
        HStack(spacing: 10) {
            ForEach(buttons, id: \.kind) { button in
                OperationButtonView(
                    model: model, session: session, state: state, button: button, identifierPrefix: identifierPrefix)
            }
        }
    }
}

private struct OperationButtonView: View {
    let model: TimerModel
    let session: SessionId
    let state: UnendedTimerState
    let button: OperationButton
    let identifierPrefix: String

    var body: some View {
        let title = operationButtonTextOf(button.kind, state)
        let symbol = operationSymbolOf(button.kind)
        let action = { model.operate(button.kind, session: session) }
        Group {
            switch button.emphasis {
            case .primary:
                switch operationColorOf(button.kind, state) {
                case .phase(let color):
                    Button(action: action) { Label(title, systemImage: symbol).frame(minWidth: 120) }
                        .buttonStyle(.borderedProminent)
                        .tint(color)
                case .neutral:
                    Button(action: action) { Label(title, systemImage: symbol).frame(minWidth: 120) }
                        .buttonStyle(.bordered)
                }
            case .secondary:
                Button(title, systemImage: symbol, action: action)
                    .buttonStyle(.bordered)
            case .quiet:
                Button(title, systemImage: symbol, action: action)
                    .buttonStyle(.borderless)
                    .foregroundStyle(.secondary)
            }
        }
        .disabled(model.pending)
        .shortcutHelp("\(title)（\(shortcutTextOf(button.kind))）")
        .accessibilityIdentifier("\(identifierPrefix)operation.\(button.kind.rawValue)")
    }
}

/// iPhone の操作のボタン（Issue #121）。主な操作を大きく1つ置き、ほかの操作（中断・終了など）は同じ形の小さいボタンにして
/// その下に横に並べる。主な操作が2つある（一時停止中の休憩の再開と休憩スキップ）ときは、先のものだけを大きくする。
/// どのボタンもアイコンとラベルを並べる（Issue #122）
private struct PhoneOperationButtons: View {
    let model: TimerModel
    let session: SessionId
    let state: UnendedTimerState
    let buttons: [OperationButton]
    let identifierPrefix: String

    var body: some View {
        VStack(spacing: 10) {
            if let main = buttons.first {
                switch operationColorOf(main.kind, state) {
                case .phase(let color):
                    button(main, isMain: true).buttonStyle(.borderedProminent).tint(color)
                case .neutral:
                    button(main, isMain: true).buttonStyle(.bordered)
                }
            }
            HStack(spacing: 10) {
                ForEach(buttons.dropFirst(), id: \.kind) { other in
                    button(other, isMain: false).buttonStyle(.bordered).foregroundStyle(.primary)
                }
            }
            // 字を縮めたボタン（休憩をスキップ）も低くならないよう、並んだボタンの高さをいちばん高いものにそろえる
            .fixedSize(horizontal: false, vertical: true)
        }
        .controlSize(.large)
        .labelStyle(.titleAndIcon)
        .frame(maxWidth: phoneControlsMaxWidth)
    }

    private func button(_ button: OperationButton, isMain: Bool) -> some View {
        Button {
            model.operate(button.kind, session: session)
        } label: {
            Label(operationButtonTextOf(button.kind, state), systemImage: operationSymbolOf(button.kind))
                .phoneOperationLabel(main: isMain)
        }
        .disabled(model.pending)
        .accessibilityIdentifier("\(identifierPrefix)operation.\(button.kind.rawValue)")
    }
}

/// 主な操作の色。集中の再開始は集中、休憩スキップは休憩の色、それ以外はいまのフェーズ（切り替え待ちなら、
/// これから始まるフェーズ）の色。一時停止などを主にするときは色をつけず、塗りつぶさないボタンにする
/// （`.primary` で塗ると、地と文字が同じ色になって読めない）
private func operationColorOf(_ kind: SessionOperationKind, _ state: UnendedTimerState) -> PrimaryColor {
    switch kind {
    case .restartFocus: .phase(PhaseStyle.focus.color)
    case .skipBreak: .phase(PhaseStyle.breakTime.color)
    case .resume, .advance: .phase(PhaseStyle.of(state).color)
    case .pause, .abort, .end: .neutral
    }
}

private enum PrimaryColor {
    case phase(Color)
    case neutral
}

extension View {
    /// iPhone の操作のボタンの文言。ボタンの幅いっぱいに置き、折り返さずに、入りきらなければ字を縮める。
    /// 主な操作（開始・再開・一時停止など）は字を大きくし、ほかの操作のボタンより高くする（Issue #121）
    fileprivate func phoneOperationLabel(main: Bool) -> some View {
        lineLimit(1)
            .minimumScaleFactor(0.7)
            .font(main ? .title3.weight(.semibold) : .body)
            .padding(.vertical, main ? 6 : 0)
            // ほかの操作のボタンは、並んだボタンの高さに合わせて伸びる（`PhoneOperationButtons`）
            .frame(maxWidth: .infinity, maxHeight: main ? nil : .infinity)
    }

    /// 操作のボタンの見せ方。iPhone と iPad はアイコンと文言を並べ、Watch のアイコンだけのボタンと結びつけて覚えてもらう
    /// （Issue #122）。Mac は文言だけのまま
    @ViewBuilder
    fileprivate func operationLabelStyle() -> some View {
        #if os(macOS)
            labelStyle(.titleOnly)
        #else
            labelStyle(.titleAndIcon)
        #endif
    }

    /// ショートカットを添えたボタンの説明。ショートカットがあるのは Mac のメニュー（`TimerCommands`）だけなので、
    /// iPhone と iPad では出さない
    @ViewBuilder
    fileprivate func shortcutHelp(_ text: String) -> some View {
        #if os(macOS)
            help(text)
        #else
            self
        #endif
    }
}

/// ボタンの説明に添えるショートカットの表記
private func shortcutTextOf(_ kind: SessionOperationKind) -> String {
    let shortcut = shortcutOf(kind)
    let shift = shortcut.modifiers.contains(.shift) ? "⇧" : ""
    return "\(shift)⌘\(shortcut.key.character.uppercased())"
}

/// 操作のキーボードショートカット（Mac のメニューの `TimerCommands`）。文字の入力欄と重ならないよう、どれも ⌘ と組み合わせる。
/// 矢印キーは入力欄のカーソル移動に使うので避ける
func shortcutOf(_ kind: SessionOperationKind) -> KeyboardShortcut {
    switch kind {
    case .pause: KeyboardShortcut("p")
    case .resume: KeyboardShortcut("r")
    // ⌘. は macOS で「取り消す」の決まったキー
    case .abort: KeyboardShortcut(".")
    case .restartFocus: KeyboardShortcut("r", modifiers: [.command, .shift])
    case .advance: KeyboardShortcut("]")
    case .skipBreak: KeyboardShortcut("]", modifiers: [.command, .shift])
    // 押し間違えて閉じないよう、⇧ も要る
    case .end: KeyboardShortcut("e", modifiers: [.command, .shift])
    }
}
