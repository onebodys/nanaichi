import Foundation
import NanaichiDomain
import NanaichiWatchLink
import UIKit

/// Watch から届いた録音を、端末の中で文字にして、いまの記録先にジャーナル記入として書く（ADR 0031、Issue #74）。
///
/// - 録音が届いたとき・Watch とつながったとき・アプリが前に出たときに、置いている録音を文字にして書く（`settleRecordings`）
/// - 記入にした・断ったら、音声を消して Watch に結果を返す。文字にできなかった・記録先に届かなかったら残し、次の機会に書き直す
/// - 開いているセッションに書いたら、今の様子を読み直して画面と通知の予約と Watch に反映する（自動終了の時刻が延びる）
/// - 一度に1つだけ走らせる。走っているあいだに届いたら、終わってからもう一度走らせる
@MainActor
final class WatchRecordingIntake {
    let folder: RecordingFolder
    private let relay: WatchRelay
    private let model: PhoneModel
    private var running = false
    private var again = false
    /// 裏で録音が届いたときも、文字にして書き終えるまで OS に止めるのを待ってもらう
    private var background = UIBackgroundTaskIdentifier.invalid

    init(folder: RecordingFolder, relay: WatchRelay, model: PhoneModel) {
        self.folder = folder
        self.relay = relay
        self.model = model
    }

    /// 置いている録音を文字にして書く。Watch に結果を返せないうち（WatchConnectivity が動き始める前）は書かない
    func settle() {
        guard relay.canTellRecordingOutcome else { return }
        guard !running else {
            again = true
            return
        }
        running = true
        // 待てる時間を過ぎたら、途中でも OS に返す（止められても、録音は残っているので次の機会に書き直す）
        background = UIApplication.shared.beginBackgroundTask(withName: "Watch の録音を記入にする") { [weak self] in
            self?.endBackground()
        }
        Task {
            repeat {
                again = false
                await settleOnce()
            } while again
            running = false
            endBackground()
        }
    }

    private func endBackground() {
        guard background != .invalid else { return }
        UIApplication.shared.endBackgroundTask(background)
        background = .invalid
    }

    private func settleOnce() async {
        let sessions = Dictionary(folder.recordings().map { ($0.id, $0.session) }) { first, _ in first }
        let outcomes = await settleRecordings(
            in: folder, recordStore: { [model] in (model.services.backend, model.services.recordStore.store) },
            transcribe: transcribeOnDevice)
        for outcome in outcomes { relay.tell(outcome) }
        let written = Set(
            outcomes.compactMap { outcome -> SessionId? in
                switch outcome {
                case .written(let id): sessions[id]
                case .refused: nil
                }
            })
        if !written.isEmpty { await model.services.timer.reloadAfterRecordedEntries(in: written) }
    }
}
