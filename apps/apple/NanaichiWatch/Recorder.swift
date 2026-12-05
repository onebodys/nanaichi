import AVFoundation
import NanaichiWatchLink

/// Watch のマイクで録音する（Issue #74）
@MainActor
protocol Recorder {
    /// マイクを使ってよいか。まだ決まっていなければ尋ねる
    func requestPermission() async -> Bool
    /// `url` に録音し始める。始められなければ false
    func start(writingTo url: URL) -> Bool
    /// 録音を止めて、ファイルを閉じる
    func stop()
}

/// AVAudioRecorder で録音する。iPhone で文字にするのに足りる音質（16kHz・モノラルの AAC）にして、ファイルを小さくする
@MainActor
final class MicrophoneRecorder: Recorder {
    private var recorder: AVAudioRecorder?

    func requestPermission() async -> Bool {
        switch AVAudioApplication.shared.recordPermission {
        case .granted: true
        case .denied: false
        case .undetermined: await AVAudioApplication.requestRecordPermission()
        @unknown default: false
        }
    }

    func start(writingTo url: URL) -> Bool {
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: 16_000,
            AVNumberOfChannelsKey: 1,
            AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue,
        ]
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.record, mode: .default)
            // 録音しているあいだもフェーズの切り替わりを振動で知らせる（既定では、録音のあいだは振動を鳴らさない）
            try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
            try session.setActive(true)
            let recorder = try AVAudioRecorder(url: url, settings: settings)
            // 録音の画面が 60 秒で止めて送る。画面が止められなかったときも、少し過ぎたら録音を止める
            if recorder.record(forDuration: TimeInterval(recordingLimitSeconds + 1)) {
                self.recorder = recorder
                return true
            }
        } catch {}
        // 始められなかったら、録音のための音声のセッションを残さない（残すとほかの音を止めたままになる）
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
        return false
    }

    func stop() {
        recorder?.stop()
        recorder = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

#if DEBUG
    /// XCUITest のための、マイクの代わり。デバッグのビルドにだけある。シミュレーターのマイクを使わず、許可を尋ねる OS の画面も出さない。
    /// `NANAICHI_WATCH_MIC` が `denied` なら、マイクの使用を断られていることにする
    @MainActor
    final class StubRecorder: Recorder {
        private let granted: Bool

        init(_ environment: [String: String]) {
            granted = environment["NANAICHI_WATCH_MIC"] != "denied"
        }

        func requestPermission() async -> Bool { granted }

        func start(writingTo url: URL) -> Bool {
            FileManager.default.createFile(atPath: url.path(percentEncoded: false), contents: Data("録音".utf8))
        }

        func stop() {}
    }
#endif
