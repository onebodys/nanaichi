import Foundation
import NanaichiDomain
import NanaichiPresentation
import Synchronization

// Watch の音声入力の録音（GLOSSARY の「録音」、ADR 0031、Issue #74）。
//
// 録音は頼み（`WatchMessage`）にせず、WatchConnectivity のファイルの転送で送る。ファイルの転送は iPhone に届かないあいだも
// OS が預かり、届くようになったら送るので、Watch は iPhone に届くかを気にせず録音できる。添える情報（`WatchRecording`）は
// ファイルのメタデータに入れる。iPhone は届いた録音を文字にして記入にし、記入にした・断ったという結果（`RecordingOutcome`）を
// `transferUserInfo` で返す。これも Watch のアプリが動いていないあいだは OS が預かり、次に動いたときに届く。
//
// - Watch は録音を `RecordingFolder` に置き、iPhone から結果が届くまで音声ごと残す。転送が終わっても、iPhone が録音を
//   置けたとは限らない（移せなかった・アプリを入れ直した）ので、iPhone とつながるたびに送り直す。結果が届くまでは、
//   記入になっていない録音として録音ボタンの印に数える
// - iPhone は届いた録音を `RecordingFolder` に移す。同じ録音をもう置いていれば、届いたものは捨てる（文字にしている音声を消さない）。
//   文字にして記入にしたら（断ったときも）、結果を Watch に返してから音声ごと消す。
//   文字にできなかった・記録先に届かなかったものは残し、あとで文字にし直す

extension WatchLinkCoding {
    /// 録音のファイルのメタデータに、添える情報（`WatchRecording`）を入れるキー
    public static let recordingKey = "recording"
    /// iPhone が Watch に返す、録音をどうしたか（`RecordingOutcome`）を入れるキー
    public static let recordingOutcomeKey = "recordingOutcome"
}

/// 録音は 60 秒で自動で止めて送る（Issue #74）
public let recordingLimitSeconds = 60

extension WatchRecording {
    /// Watch が画面に出している `shown` のセッションで、いま（Watch の時刻 `deviceNow`）録音を始めるときの録音。
    /// 録音した時刻は、iPhone が測った時計のずれで見積もった記録先の時刻にする。最後に受け取ったスナップショットが
    /// セッション中で、その時刻にセッションが終わっていない（終了した・自動終了の時刻を過ぎた、でない）ときだけ録音する（ADR 0031）
    public static func starting(
        shown: PhoneSnapshotLoading, deviceNow: Instant, newId: () -> JournalEntryId
    ) -> WatchRecording? {
        guard case .loaded(let snapshot) = shown, case .session(_, _, let session, _) = snapshot.received.snapshot else {
            return nil
        }
        let recordedAt = snapshot.received.serverNow(deviceNow: deviceNow)
        guard UnendedTimerState(session.stateAt(recordedAt)) != nil else { return nil }
        return WatchRecording(
            id: newId(), recordedAt: recordedAt, session: session.id, recordStore: snapshot.recordStore.store)
    }
}

/// 録音の残り秒。録音を始めた Watch の時刻 `startedAt` から `limitSeconds` 秒で 0 になる。秒の途中は切り上げる
public func recordingRemainingSeconds(startedAt: Instant, deviceNow: Instant, limitSeconds: Int = recordingLimitSeconds)
    -> Int
{
    let remainingMs = Int64(limitSeconds) * 1000 - (deviceNow.milliseconds - startedAt.milliseconds)
    guard remainingMs > 0 else { return 0 }
    return Int((remainingMs + 999) / 1000)
}

/// iPhone が Watch の録音をどうしたか。Watch はこれを受け取って録音を消す
public enum RecordingOutcome: Hashable, Sendable, Codable {
    /// 文字にして記入にした
    case written(id: JournalEntryId)
    /// 記入にせずに断った
    case refused(id: JournalEntryId, reason: RecordingRefusal)

    public var id: JournalEntryId {
        switch self {
        case .written(let id), .refused(let id, _): id
        }
    }
}

/// iPhone が録音を記入にせずに断った理由
public enum RecordingRefusal: String, Hashable, Sendable, Codable {
    /// 録音した時刻に、録音したときのセッションが終わっていた（`RECORDED_AFTER_SESSION_ENDED`）
    case recordedAfterSessionEnded
    /// 録音したあとに、iPhone の記録先が替わった（ログイン・ログアウトした、この端末の記録を消した）
    case recordStoreChanged
    /// 録音したときのセッションが、いまの記録先にない（`SESSION_NOT_FOUND`）
    case sessionNotFound
    /// 文字にしたら、言葉がなかった
    case nothingHeard
    /// 記録先が、やり直しても受け付けない理由で断った（録音から来た記入には起きないはずのもの）
    case notWritable
}

/// 断られた録音を Watch に知らせる文言
public func recordingRefusalMessageOf(_ reason: RecordingRefusal) -> String {
    let lead = "録音を記入にできませんでした。"
    return switch reason {
    case .recordedAfterSessionEnded: lead + "セッションが終わっていました。"
    case .recordStoreChanged: lead + "iPhone でログイン・ログアウトして、記録先が替わっていました。"
    case .sessionNotFound: lead + "録音したセッションが記録にありませんでした。"
    case .nothingHeard: lead + "言葉を聞き取れませんでした。"
    case .notWritable: lead + "記録先が受け付けませんでした。"
    }
}

/// マイクの使用を断られていたときに、録音ボタンを押したら出す文言
public let microphoneDeniedMessage = "マイクが許可されていません。Watch の設定の「プライバシーとセキュリティ」>「マイク」で nanaichi を許可してください。"

/// iPhone が録音を文字にした結果
public enum Transcription: Sendable {
    /// 文字にした本文（PII なので包む）
    case text(Sensitive<String>)
    /// 音声を読めない（録音がすぐ止まって空だったなど）。文字にし直しても変わらないので、言葉がなかったとして断る
    case unreadable
    /// いまは文字にできない（言語のモデルがまだない・この iPhone が対応していないなど）。音声を残して、あとで文字にし直す
    case unavailable
}

/// 端末に置いておく録音。音声（`<録音の ID>.m4a`）と、添える情報（`<録音の ID>.json`）を1つのフォルダに置く。
/// Watch は録音してから結果が届くまで、iPhone は届いてから文字にして記入にするまで置く。
/// 音声と本文は端末の外に出さないので、フォルダはバックアップから外す。
///
/// iPhone では、届いた録音を置く（WatchConnectivity のキュー）のと、文字にして消す（メインアクター）のが別のスレッドで走るので、
/// 読み書きは1つずつにする。同じフォルダを使うところには、この値をコピーして渡す（作り直すと鍵が別になる）。
/// 消すときは添える情報を先に消す。途中で止められて音声だけが残っても、`removeIncomplete` で消せる
public struct RecordingFolder: Sendable {
    public let directory: URL
    private let lock = FolderLock()

    public init(directory: URL) {
        self.directory = directory
    }

    /// 録音 `id` の音声の置き場所。Watch はここに録音する
    public func audioURL(of id: JournalEntryId) -> URL {
        directory.appending(path: "\(id.rawValue).m4a")
    }

    /// フォルダを作る（あれば何もしない）。録音する前と、届いた録音を移す前に呼ぶ
    public func prepare() throws {
        try lock.run { try createDirectory() }
    }

    /// 録音を置く。音声は `audioURL(of:)` に書いてあるもの
    public func keep(_ recording: WatchRecording) throws {
        try lock.run { try writeInfo(recording) }
    }

    /// 届いた音声 `audio` をこのフォルダに移して、録音を置く（iPhone）。同じ録音をもう置いていれば何もしない
    /// （Watch は結果が届くまで送り直すので、文字にしているあいだに同じ録音が届くことがある。置いている音声を消すと、
    /// 文字にする途中で音声を読めなくなる）。途中まで置いた録音（音声だけ・添える情報だけ）は置き直す。
    /// 置けなかったら、移した音声も消す（音声だけを残さない）
    public func adopt(_ recording: WatchRecording, audio: URL) throws {
        try lock.run {
            guard !holds(recording.id) else { return }
            try createDirectory()
            let destination = audioURL(of: recording.id)
            try? FileManager.default.removeItem(at: destination)
            try FileManager.default.moveItem(at: audio, to: destination)
            do { try writeInfo(recording) } catch {
                try? FileManager.default.removeItem(at: destination)
                throw error
            }
        }
    }

    /// 置いている録音を、録音した順に
    public func recordings() -> [WatchRecording] {
        lock.run { readRecordings() }
    }

    public func hasAudio(_ id: JournalEntryId) -> Bool {
        lock.run { exists(audioURL(of: id)) }
    }

    /// 音声と添える情報を消す。添える情報から消す
    public func remove(_ id: JournalEntryId) {
        lock.run { removeFiles(of: id) }
    }

    /// 録音 `id` の音声がなければ添える情報を消して true。確かめるのと消すのを1つの読み書きにする
    /// （あいだに同じ録音が届いて置き直されたら、それは消さない）
    public func removeIfAudioMissing(_ id: JournalEntryId) -> Bool {
        lock.run {
            guard !exists(audioURL(of: id)) else { return false }
            removeFiles(of: id)
            return true
        }
    }

    /// 音声と添える情報がそろっていない録音（録音中・置く途中・消す途中にアプリが止められた）を消す。
    /// アプリを起動したときの、録音し始める前（Watch）・録音を受け取り始める前（iPhone）に呼ぶ
    public func removeIncomplete() {
        lock.run {
            let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path(percentEncoded: false))) ?? []
            let complete = Set(readRecordings().filter { exists(audioURL(of: $0.id)) }.map(\.id.rawValue))
            for name in names {
                let stem = (name as NSString).deletingPathExtension
                guard !complete.contains(stem) else { continue }
                try? FileManager.default.removeItem(at: directory.appending(path: name))
            }
        }
    }

    private func infoURL(of id: JournalEntryId) -> URL {
        directory.appending(path: "\(id.rawValue).json")
    }

    private func exists(_ url: URL) -> Bool {
        FileManager.default.fileExists(atPath: url.path(percentEncoded: false))
    }

    private func holds(_ id: JournalEntryId) -> Bool {
        exists(audioURL(of: id)) && exists(infoURL(of: id))
    }

    private func createDirectory() throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var directory = directory
        try directory.setResourceValues(values)
    }

    private func writeInfo(_ recording: WatchRecording) throws {
        try createDirectory()
        try WatchLinkCoding.encode(recording).write(to: infoURL(of: recording.id), options: .atomic)
    }

    private func readRecordings() -> [WatchRecording] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path(percentEncoded: false))) ?? []
        return names.filter { $0.hasSuffix(".json") }
            .compactMap { name in
                (try? Data(contentsOf: directory.appending(path: name)))
                    .flatMap { WatchLinkCoding.decode(WatchRecording.self, from: $0) }
            }
            .sorted { ($0.recordedAt, $0.id.rawValue) < ($1.recordedAt, $1.id.rawValue) }
    }

    private func removeFiles(of id: JournalEntryId) {
        try? FileManager.default.removeItem(at: infoURL(of: id))
        try? FileManager.default.removeItem(at: audioURL(of: id))
    }
}

/// `RecordingFolder` の読み書きを1つずつにする鍵
private final class FolderLock: Sendable {
    private let mutex = Mutex(())

    func run<Value>(_ body: () throws -> Value) rethrows -> Value {
        try mutex.withLock { _ in try body() }
    }
}

// MARK: - Watch

extension RecordingFolder {
    /// iPhone に送る録音。結果が届いていない（音声が残っている）もの
    public func toSend() -> [WatchRecording] {
        lock.run { readRecordings().filter { exists(audioURL(of: $0.id)) } }
    }

    /// iPhone から結果が届いた。録音を消し、断られたなら知らせる理由を返す。
    /// もう消していた録音（同じ録音を送り直して、結果が2回届いた）なら、二度知らせないよう nil を返す
    public func resolve(_ outcome: RecordingOutcome) -> RecordingRefusal? {
        lock.run {
            let known = exists(infoURL(of: outcome.id))
            removeFiles(of: outcome.id)
            guard known, case .refused(_, let reason) = outcome else { return nil }
            return reason
        }
    }
}

// MARK: - iPhone

/// iPhone が文字にして書いた（または断った）録音と、Watch に返した結果
public struct SettledRecording: Hashable, Sendable {
    public let recording: WatchRecording
    public let outcome: RecordingOutcome
}

/// iPhone が置いている録音を、録音した順に文字にして、いまの記録先に記入として書く（`writeWatchRecording`）。
/// 記入にした・断ったものは、結果を `tell` で Watch に返してから音声ごと消す。返す前に消すと、そのあいだにアプリが止められたとき
/// 結果を返せなくなる（返したあとに止められたら、次に呼んだときに同じ結果をもう一度返す）。`tell` が返せなかった（false）なら、
/// 消さずにそこでやめる。文字にできなかった・記録先に届かなかったものは残し、次に呼んだときに文字にし直す。
///
/// - `recordStore` はいまの記録先とその印。文字にするあいだにログイン・ログアウトすることがあるので、書く直前にも読み直す
/// - 録音したときの記録先がいまのものと違えば、文字にせずに断る（Issue #74）。セッションが終わっていたかは記録先が書くときに
///   決めるので、その断りは文字にしたあとになる。そのときも本文は書かずに捨てる
/// - 音声のない録音（置く途中で止められた）は書けないので消す。Watch は結果が届くまで音声を残し、送り直す
/// - `transcribe` は音声のファイルを端末の中で文字にする
@MainActor
@discardableResult
public func settleRecordings(
    in folder: RecordingFolder, recordStore: () -> (any Backend, RecordStoreId),
    transcribe: (URL) async -> Transcription, tell: (RecordingOutcome) -> Bool
) async -> [SettledRecording] {
    var settled: [SettledRecording] = []
    for recording in folder.recordings() {
        guard !folder.removeIfAudioMissing(recording.id) else { continue }
        guard let outcome = await settle(recording, in: folder, recordStore: recordStore, transcribe: transcribe) else {
            continue
        }
        guard tell(outcome) else { break }
        folder.remove(recording.id)
        settled.append(SettledRecording(recording: recording, outcome: outcome))
    }
    return settled
}

/// 録音を文字にして書いた結果。残してあとでやり直すなら nil
@MainActor
private func settle(
    _ recording: WatchRecording, in folder: RecordingFolder, recordStore: () -> (any Backend, RecordStoreId),
    transcribe: (URL) async -> Transcription
) async -> RecordingOutcome? {
    guard recording.recordStore == recordStore().1 else {
        return .refused(id: recording.id, reason: .recordStoreChanged)
    }
    let body: JournalEntryBody
    switch await transcribe(folder.audioURL(of: recording.id)) {
    case .unavailable: return nil
    case .unreadable: return .refused(id: recording.id, reason: .nothingHeard)
    case .text(let text):
        // 記入の本文の決まり（前後の空白を落として 1〜10,000 文字）に合わせる。長すぎれば切る
        guard let fitted = JournalEntryBody.truncating(text.unwrap()) else {
            return .refused(id: recording.id, reason: .nothingHeard)
        }
        body = fitted
    }
    let (backend, store) = recordStore()
    let written = await writeWatchRecording(
        recording, body: body.unwrap(), tags: [], using: backend, recordStore: store)
    switch written {
    case .success: return .written(id: recording.id)
    case .failure(.recordStoreChanged): return .refused(id: recording.id, reason: .recordStoreChanged)
    case .failure(.backend(.rejected(let code))): return outcomeOf(code, recording: recording.id)
    // 記録先に届かなかった・保存できなかった・応答が読めなかった。やり直せば通りうるので残す
    case .failure(.backend(.unreachable)), .failure(.backend(.storageFailed)), .failure(.backend(.broken)): return nil
    }
}

/// 記録先が録音の記入を断ったときの結果。やり直せば通りうるなら nil（残してあとで書き直す）
private func outcomeOf(_ code: ApiErrorCode, recording id: JournalEntryId) -> RecordingOutcome? {
    switch code {
    case .recordedAfterSessionEnded: .refused(id: id, reason: .recordedAfterSessionEnded)
    case .sessionNotFound: .refused(id: id, reason: .sessionNotFound)
    // 前に記入にした録音を Watch が送り直し、そのあいだに記入が削除された。記入にしたことに変わりはなく、
    // 削除した記入と同じ ID では書けない（ADR 0010）ので、やり直さない
    case .journalEntryNotFound: .written(id: id)
    // ログインが切れた（記録先がこの端末に替わり、次は記録先が替わったと断る）、短い時間に多すぎた
    case .unauthenticated, .rateLimited: nil
    // 許可リストから外れた（ログインは切れず記録先も替わらないので、やり直しても変わらない）と、
    // 録音から来た記入には起きないはずのもの。残さずに断る
    case .emailNotAllowed, .invalidRequest, .sessionAlreadyInProgress, .noSessionInProgress, .anotherSessionInProgress, .operationRejected,
        .eventIdConflict, .tagLimitExceeded, .tagNotFound, .taskNotFound, .taskFlagOff, .websocketUpgradeRequired,
        .crossOriginRejected, .invalidGrant:
        .refused(id: id, reason: .notWritable)
    }
}
