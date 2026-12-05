import AVFoundation
import NanaichiDomain
import NanaichiWatchLink
import Speech

/// Watch の録音を、iPhone の端末の中で文字にする（ADR 0031、Issue #74）。SpeechAnalyzer の SpeechTranscriber は端末の中で
/// 文字にし、音声を Apple のサーバーに送らない。日本語の言語のモデルがまだなければ入れる（モデルを取ってくるだけで、音声は送らない）。
/// 音声を読めなければ断る。文字にできなければ（この iPhone が対応していない・モデルを入れられない）、あとで文字にし直す。
/// 失敗の理由は出さない（音声と本文を扱うので、エラーの文字列もログに残さない）
func transcribeOnDevice(_ audio: URL) async -> Transcription {
    guard let file = try? AVAudioFile(forReading: audio) else { return .unreadable }
    guard SpeechTranscriber.isAvailable,
        let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: "ja-JP"))
    else { return .unavailable }
    let transcriber = SpeechTranscriber(locale: locale, preset: .transcription)
    do {
        // 使う言語をこのアプリのものとして取っておく（取ってあれば何もしない）。取れなくても、入っているモデルで試す
        _ = try? await AssetInventory.reserve(locale: locale)
        if let installation = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
            try await installation.downloadAndInstall()
        }
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        async let text = transcriber.results.reduce(into: "") { text, result in
            text += String(result.text.characters)
        }
        if let end = try await analyzer.analyzeSequence(from: file) {
            try await analyzer.finalizeAndFinish(through: end)
        } else {
            await analyzer.cancelAndFinishNow()
        }
        return .text(Sensitive(try await text))
    } catch {
        return .unavailable
    }
}
