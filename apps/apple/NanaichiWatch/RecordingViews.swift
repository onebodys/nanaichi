import NanaichiPresentation
import SwiftUI

/// 録音ボタン（マイクのアイコン、文言なし、Issue #74）。VoiceOver は GLOSSARY の「録音」を読む。
/// ジャーナルのフェーズではジャーナルの色で塗る。iPhone で記入になっていない録音があれば、その数を印にして重ねる
struct RecordButton: View {
    let unsettled: Int
    let inJournalPhase: Bool
    let action: () -> Void

    var body: some View {
        let button = Button(action: action) {
            Image(systemName: "mic.fill")
                .frame(maxWidth: .infinity)
                .overlay(alignment: .topTrailing) {
                    if unsettled > 0 {
                        Text("\(unsettled)")
                            .font(.system(size: 11, weight: .bold, design: .rounded))
                            .monospacedDigit()
                            .foregroundStyle(.black)
                            .padding(.horizontal, 3)
                            // ジャーナルの色で塗ったボタンの上でも見えるよう白にする
                            .background(Capsule().fill(.white))
                            .offset(x: 6, y: -6)
                            // 数は録音ボタンの値として読む
                            .accessibilityHidden(true)
                    }
                }
        }
        .accessibilityLabel("録音")
        .accessibilityValue(unsettled > 0 ? "記入になっていない録音 \(unsettled)件" : "")
        .accessibilityIdentifier("watch.record")
        if inJournalPhase {
            button.buttonStyle(.borderedProminent).tint(PhaseStyle.journal.color)
        } else {
            button.buttonStyle(.bordered)
        }
    }
}

/// 録音の画面（Issue #74）。残り秒と、✓（送る）と ×（捨てる）だけを置き、SE 3（40mm）にスクロールせずに収める。
/// 録音しているあいだもタイマーは裏で進み、60 秒たったら止めて送る
struct RecordingScreen: View {
    let model: RecordingModel

    var body: some View {
        VStack(spacing: 2) {
            HStack(spacing: 4) {
                Image(systemName: "mic.fill")
                    .foregroundStyle(.red)
                    .accessibilityHidden(true)
                Text("録音中")
                    .accessibilityIdentifier("recording.title")
            }
            .font(.headline)
            .lineLimit(1)
            .minimumScaleFactor(0.7)
            Spacer(minLength: 0)
            Text(countdownTextOf(remainingSeconds: model.remainingSeconds))
                .font(.system(size: 44, weight: .light, design: .rounded))
                .monospacedDigit()
                .lineLimit(1)
                .minimumScaleFactor(0.6)
                .contentTransition(.numericText(countsDown: true))
                .accessibilityLabel(countdownAccessibilityTextOf(remainingSeconds: model.remainingSeconds))
                .accessibilityIdentifier("recording.remaining")
            Spacer(minLength: 0)
            HStack(spacing: 6) {
                Button(role: .destructive, action: model.discard) {
                    Label("録音を捨てる", systemImage: "xmark")
                        .labelStyle(.iconOnly)
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .accessibilityIdentifier("recording.discard")
                Button(action: model.send) {
                    Label("録音を送る", systemImage: "checkmark")
                        .labelStyle(.iconOnly)
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .tint(PhaseStyle.journal.color)
                .accessibilityIdentifier("recording.send")
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
