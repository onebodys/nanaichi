import NanaichiDomain
import NanaichiPresentation
import SwiftUI

/// iPhone のジャーナル記入の本文と送れなかった記入（Issue #80、`JournalDraft`。Mac と同じ）。
/// 記入のシートを閉じても書きかけの本文と送れなかった記入が残るよう、シートの外のホームが持つ（Issue #121）。
///
/// 送ると本文は空になり、続けて書ける。送れなかったとき、本文が空なら戻す。送っている間に書き足していれば、
/// 送れなかった記入を帯に残し、送り直す・入力欄に戻す・捨てるを選べるようにする。タグはつけない（Issue #70）
@Observable
@MainActor
final class JournalComposer {
    var draft = JournalDraft()
    private(set) var sending = false
    @ObservationIgnored private let timer: TimerModel

    init(timer: TimerModel) {
        self.timer = timer
    }

    /// 書けるセッション。セッションの外なら nil
    var session: SessionId? { timer.view.writableSession }

    var canSend: Bool {
        session != nil && !sending && !draft.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// 送れずに残っている記入があるか（`JournalDraft.hasUnsent`）
    var hasUnsent: Bool { draft.hasUnsent }

    /// 記入のシートを開けるか。セッションの外でも、帯の記入や入力欄の本文が残っていれば、開いて見られるようにする
    var canOpen: Bool { session != nil || !draft.unsent.isEmpty || !draft.body.isEmpty }

    func submit() {
        guard canSend, let session else { return }
        sending = true
        // 送っている間も続けて書けるよう、先に空にする
        let submission = draft.submit(tags: [], in: session, newId: newEntryId)
        Task {
            if await !timer.write(submission) { draft.failed(submission, in: session) }
            sending = false
        }
    }

    func resend(_ id: JournalEntryId) {
        guard let session, let submission = draft.resend(id, in: session) else { return }
        Task {
            if await timer.write(submission) { draft.resent(id) } else { draft.resendFailed(id) }
        }
    }
}

/// ツールバーの鉛筆のボタン。記入のシートを開く（`JournalComposer.canOpen`。セッションの外でも、帯の記入や残った本文を
/// コピーしたり捨てたりできるように）。ジャーナルのフェーズのあいだはジャーナルの色にする。送れずに残っている記入があれば赤い点を付け、
/// シートを閉じている間に送れなかったときも気づけるようにする
struct JournalButton: View {
    let composer: JournalComposer
    let inJournalPhase: Bool
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            Label {
                Text("ジャーナル記入")
            } icon: {
                Image(systemName: PhaseStyle.journal.symbol)
                    .overlay(alignment: .topTrailing) {
                        if composer.hasUnsent {
                            Circle().fill(.red).frame(width: 8, height: 8).offset(x: 3, y: -3)
                        }
                    }
            }
        }
        // ツールバーは既定の見た目のボタンをアイコンだけに置き換え、赤い点を落とすので、ボタンの見た目をそのまま出させる
        .buttonStyle(.borderless)
        .tint(inJournalPhase ? PhaseStyle.journal.color : nil)
        .disabled(!composer.canOpen)
        .accessibilityValue(composer.hasUnsent ? "送れなかった記入あり" : "")
        .accessibilityIdentifier("toolbar.journal")
    }
}

/// ジャーナル記入のシート（docs/PRODUCT.md「画面」）。タイマーの画面には入力欄を置かず、ここで書く（Issue #121）。
///
/// 開いたらすぐ書けるようカーソルを置き、ジャーナルのフェーズのあいだは枠をジャーナルの色にする。送信ボタンは
/// キーボードに隠れないナビゲーションバーに置き、Return は改行にする（iPhone のキーボードには ⌘ がないので、
/// 送信キーは選ばせない）。シートに隠れたタイマーの代わりに、いまのフェーズと残り時間を上に出す。
/// セッションの外では書けないので入力欄を使えなくする。書いている間にセッションが終わったら（ほかの端末で終えた、
/// 自動終了したなど）上に終わったことを出し、残った本文はコピーするか捨てられるようにする（次のセッションでも書き続けられる）
struct JournalSheet: View {
    let timer: TimerModel
    @Bindable var composer: JournalComposer
    @Environment(\.dismiss) private var dismiss
    @FocusState private var focused: Bool

    private var inSession: Bool { composer.session != nil }
    private var inJournalPhase: Bool { timer.view.journalPhase != nil }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    switch timer.view {
                    case .inSession(_, let state, _):
                        PhaseLine(state: state)
                    case .ended(_, let ended):
                        Text(endedMessageOf(ended.endedBy))
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(.secondary)
                            .accessibilityIdentifier("journal.ended")
                    case .loading, .loadFailed, .noSession:
                        EmptyView()
                    }
                    if !composer.draft.unsent.isEmpty {
                        UnsentEntries(
                            entries: composer.draft.unsent, session: composer.session, onResend: composer.resend,
                            onReturnToInput: { composer.draft.returnToInput($0) },
                            onDiscard: { composer.draft.discard($0) })
                    }
                    if inSession || composer.draft.body.isEmpty {
                        editor
                    } else {
                        HeldBody(text: composer.draft.body) { composer.draft.body = "" }
                    }
                    if let message = timer.writeErrorMessage {
                        Text(message)
                            .font(.callout)
                            .foregroundStyle(.red)
                            .accessibilityIdentifier("journal.error")
                    }
                }
                .padding()
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("ジャーナル記入")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("閉じる") { dismiss() }
                        .accessibilityIdentifier("journal.close")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("送信", action: composer.submit)
                        .tint(inJournalPhase ? PhaseStyle.journal.color : nil)
                        .disabled(!composer.canSend)
                        .accessibilityIdentifier("journal.send")
                }
            }
        }
        .onAppear {
            if inSession { focused = true }
        }
        .onChange(of: timer.view.journalPhase) { _, phase in
            if phase != nil { focused = true }
        }
        .onChange(of: inSession) { _, inSession in
            if !inSession { focused = false }
        }
    }

    private var editor: some View {
        TextEditor(text: $composer.draft.body)
            .focused($focused)
            .disabled(!inSession)
            .scrollContentBackground(.hidden)
            .accessibilityLabel("ジャーナル記入の本文")
            .accessibilityIdentifier("journal.body")
            .overlay(alignment: .topLeading) {
                if composer.draft.body.isEmpty {
                    Text(inSession ? "やったこと・次にやること・感想など" : "セッションを始めると書けます")
                        .foregroundStyle(.tertiary)
                        .padding(.top, 8)
                        .padding(.leading, 5)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
            .padding(8)
            .frame(minHeight: 200)
            .background(.background.secondary, in: RoundedRectangle(cornerRadius: 10))
            .overlay {
                RoundedRectangle(cornerRadius: 10)
                    .strokeBorder(
                        inJournalPhase ? AnyShapeStyle(PhaseStyle.journal.color) : AnyShapeStyle(.separator),
                        style: StrokeStyle(lineWidth: inJournalPhase ? 2 : 1, dash: inSession ? [] : [4, 3]))
            }
    }
}

/// セッションの外で入力欄に残っている本文。セッションの外では送れないので入力欄の代わりに出し、長押しでコピーするか
/// 捨てられるようにする。捨てなければ、次のセッションを始めたときに入力欄に入っている
private struct HeldBody: View {
    let text: String
    let discard: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(text)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("journal.heldBody")
            Text("セッションの外では送れません。次のセッションを始めると、この本文から書き続けられます。本文は長押しでコピーできます。")
                .font(.caption)
                .foregroundStyle(.secondary)
            HStack {
                Spacer()
                Button("捨てる", role: .destructive, action: discard)
                    .controlSize(.small)
                    .accessibilityIdentifier("journal.discardHeldBody")
            }
        }
        .padding(10)
        .background(.background.secondary, in: RoundedRectangle(cornerRadius: 10))
        .overlay {
            RoundedRectangle(cornerRadius: 10).strokeBorder(.separator, style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
        }
    }
}

/// シートの上に出す、いまのフェーズと残り時間（ジャーナルの1分のうち、あとどれだけ書けるか）。
/// 一時停止中は、タイマーのフェーズの札と同じく止まっていることを示す
private struct PhaseLine: View {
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
                .accessibilityIdentifier("journal.phase")
            if isPaused {
                Text("· 一時停止中")
                    .accessibilityIdentifier("journal.paused")
            }
            if let inPhase = state.inPhase {
                Text(countdownTextOf(remainingSeconds: inPhase.remainingSeconds))
                    .monospacedDigit()
                    .accessibilityLabel(countdownAccessibilityTextOf(remainingSeconds: inPhase.remainingSeconds))
            }
        }
        .font(.subheadline.weight(.medium))
        .foregroundStyle(style.color)
        .accessibilityElement(children: .contain)
    }
}
