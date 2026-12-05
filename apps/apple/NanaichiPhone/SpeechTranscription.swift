import AVFoundation
import CoreMedia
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
    } catch {
        return .unavailable
    }
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    // 文字は別のタスクで集める。解析に失敗したとき・音声がなかったときは、解析を閉じても文字の流れが終わらないことがあるので、
    // 待たずに戻る（待つと、あとの録音を文字にできなくなる）
    let collecting = Task { try await transcriber.results.reduce(into: "") { $0 += String($1.text.characters) } }
    let end: CMTime?
    do {
        end = try await analyzer.analyzeSequence(from: file)
    } catch {
        await stop(analyzer, collecting)
        return .unavailable
    }
    guard let end else {
        // 音声がなかった（録音がすぐ止まった）
        await stop(analyzer, collecting)
        return .unreadable
    }
    do {
        try await analyzer.finalizeAndFinish(through: end)
    } catch {
        await stop(analyzer, collecting)
        return .unavailable
    }
    guard let text = try? await collecting.value else { return .unavailable }
    return .text(Sensitive(text))
}

/// 解析を閉じ、文字を集めるのをやめる
private func stop(_ analyzer: SpeechAnalyzer, _ collecting: Task<String, any Error>) async {
    await analyzer.cancelAndFinishNow()
    collecting.cancel()
}
