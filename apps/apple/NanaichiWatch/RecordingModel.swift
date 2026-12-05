import Foundation
import NanaichiDomain
import NanaichiPresentation
import NanaichiWatchLink
import Observation

/// Watch の音声入力の録音（GLOSSARY の「録音」、ADR 0031、Issue #74）。
///
/// - 録音ボタンを押すと、マイクの許可を確かめて録音し始める。断られていたら、設定で許可するよう知らせる
/// - 録音の画面で ✓ を押すか 60 秒たったら、録音を `RecordingFolder` に置いて iPhone に送る。× なら捨てる。
///   録音しているあいだもタイマーは裏で進む（`WatchModel` が刻み続ける）
/// - iPhone から結果が届いたら録音を消す。それまでは音声を残して iPhone とつながるたびに送り直し、記入になっていない録音として
///   数えて録音ボタンに数を出す。断られたら一度知らせる
@Observable
@MainActor
final class RecordingModel {
    enum State: Equatable {
        case idle
        /// マイクの許可を確かめている
        case preparing
        /// 録音している。`startedAt` は録音を始めた Watch の時刻
        case recording(WatchRecording, startedAt: Instant)
    }

    private(set) var state: State = .idle
    private(set) var remainingSeconds: Int
    /// iPhone で記入になっていない録音の数
    private(set) var unsettled = 0
    /// 出している知らせ（断られた録音・マイクの許可）。1つずつ出す
    private(set) var notice: String?

    @ObservationIgnored private let link: any PhoneLink
    @ObservationIgnored private let folder: RecordingFolder
    @ObservationIgnored private let recorder: any Recorder
    @ObservationIgnored private let clock: @Sendable () -> Instant
    @ObservationIgnored private let limitSeconds: Int
    @ObservationIgnored private var ticking: Task<Void, Never>?
    /// 出すのを待っている知らせ
    @ObservationIgnored private var waitingNotices: [String] = []
    /// 閉じた知らせのあと、次の知らせを出すまで待っている
    @ObservationIgnored private var betweenNotices = false

    /// 刻みの間隔。残り秒は秒単位なので、秒の変わり目から遅れても 1/4 秒まで
    private static let tick = Duration.milliseconds(250)
    /// 送れなかった録音を送り直すまでの待ち
    private static let resendAfter = Duration.seconds(30)
    /// 知らせを閉じてから次の知らせを出すまでの間。閉じ終える前に出すと、次の知らせが出ないことがある
    private static let noticeInterval = Duration.milliseconds(700)

    init(
        link: any PhoneLink, folder: RecordingFolder, recorder: any Recorder, clock: @escaping @Sendable () -> Instant,
        limitSeconds: Int = recordingLimitSeconds
    ) {
        self.link = link
        self.folder = folder
        self.recorder = recorder
        self.clock = clock
        self.limitSeconds = limitSeconds
        remainingSeconds = limitSeconds
        // 録音中・消す途中に止められて、音声と添える情報がそろっていない録音を消してから数える
        folder.removeIncomplete()
        unsettled = folder.recordings().count
    }

    /// iPhone からの録音の知らせを受け取る。アプリが動いている間ずっと呼んだままにする
    func run() async {
        for await event in link.recordingEvents() {
            switch event {
            case .ready:
                sendAll()
            case .failed:
                Task {
                    try? await Task.sleep(for: Self.resendAfter)
                    sendAll()
                }
            case .outcome(let outcome):
                if let reason = folder.resolve(outcome) { announce(recordingRefusalMessageOf(reason)) }
                unsettled = folder.recordings().count
            }
        }
    }

    /// 録音ボタンを押した。画面に出しているセッション（`shown` で読む）で録音し始める。マイクの許可を尋ねているあいだに
    /// セッションが終わった・記録先が替わったこともあるので、許可が決まってから読む
    func start(shown: @escaping () -> PhoneSnapshotLoading) {
        guard state == .idle else { return }
        state = .preparing
        Task {
            guard await recorder.requestPermission() else {
                state = .idle
                announce(microphoneDeniedMessage)
                return
            }
            let startedAt = clock()
            guard let recording = WatchRecording.starting(shown: shown(), deviceNow: startedAt, newId: newRecordingId)
            else {
                state = .idle
                announce("セッションが終わっていたので、録音しませんでした。")
                return
            }
            guard (try? folder.prepare()) != nil, recorder.start(writingTo: folder.audioURL(of: recording.id)) else {
                // 始められなかったときも、書きかけの音声を残さない
                folder.remove(recording.id)
                state = .idle
                announce("録音を始められませんでした。")
                return
            }
            state = .recording(recording, startedAt: startedAt)
            remainingSeconds = limitSeconds
            ticking = Task { await keepTicking(startedAt: startedAt) }
        }
    }

    private func keepTicking(startedAt: Instant) async {
        while !Task.isCancelled {
            remainingSeconds = recordingRemainingSeconds(
                startedAt: startedAt, deviceNow: clock(), limitSeconds: limitSeconds)
            if remainingSeconds == 0 {
                send()
                return
            }
            try? await Task.sleep(for: Self.tick)
        }
    }

    /// ✓ を押した・60 秒たった。録音を置いて iPhone に送る
    func send() {
        guard case .recording(let recording, _) = finishRecording() else { return }
        guard folder.hasAudio(recording.id), (try? folder.keep(recording)) != nil else {
            folder.remove(recording.id)
            announce("録音を残せませんでした。")
            return
        }
        unsettled = folder.recordings().count
        link.send(recording, audio: folder.audioURL(of: recording.id))
    }

    /// × を押した。録音を捨てる
    func discard() {
        guard case .recording(let recording, _) = finishRecording() else { return }
        folder.remove(recording.id)
    }

    /// 録音を止めて、止める前の状態を返す
    private func finishRecording() -> State {
        let finished = state
        guard case .recording = finished else { return finished }
        ticking?.cancel()
        ticking = nil
        recorder.stop()
        state = .idle
        return finished
    }

    /// 結果が届いていない録音を送る。送っている途中のものは送り直さない
    private func sendAll() {
        for recording in folder.toSend() {
            link.send(recording, audio: folder.audioURL(of: recording.id))
        }
    }

    /// 知らせを出す。出している知らせがあれば、閉じたあとに出す
    private func announce(_ text: String) {
        if notice == nil, !betweenNotices { notice = text } else { waitingNotices.append(text) }
    }

    /// 出している知らせを読んだ。待っている知らせがあれば、閉じ終えるのを待ってから出す
    func dismissNotice() {
        notice = nil
        guard !waitingNotices.isEmpty, !betweenNotices else { return }
        betweenNotices = true
        Task {
            try? await Task.sleep(for: Self.noticeInterval)
            betweenNotices = false
            if notice == nil, !waitingNotices.isEmpty { notice = waitingNotices.removeFirst() }
        }
    }
}

// UUID の文字列は必ず UUID の形なので、読めないのは実装の誤り
private func newRecordingId() -> JournalEntryId { JournalEntryId(UUID().uuidString.lowercased())! }
