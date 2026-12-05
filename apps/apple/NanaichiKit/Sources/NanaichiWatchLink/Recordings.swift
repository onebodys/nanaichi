import Foundation
import NanaichiDomain
import NanaichiPresentation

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
    /// セッション中でなければ録音しない（ADR 0031）
    public static func starting(
        shown: PhoneSnapshotLoading, deviceNow: Instant, newId: () -> JournalEntryId
    ) -> WatchRecording? {
        guard case .loaded(let snapshot) = shown, case .session(_, _, let session, _) = snapshot.received.snapshot else {
            return nil
        }
        return WatchRecording(
            id: newId(), recordedAt: snapshot.received.serverNow(deviceNow: deviceNow), session: session.id,
            recordStore: snapshot.recordStore.store)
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
}

/// 断られた録音を Watch に知らせる文言
public func recordingRefusalMessageOf(_ reason: RecordingRefusal) -> String {
    let lead = "録音を記入にできませんでした。"
    return switch reason {
    case .recordedAfterSessionEnded: lead + "セッションが終わっていました。"
    case .recordStoreChanged: lead + "iPhone でログイン・ログアウトして、記録先が替わっていました。"
    case .sessionNotFound: lead + "録音したセッションが記録にありませんでした。"
    case .nothingHeard: lead + "言葉を聞き取れませんでした。"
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
/// 音声と本文は端末の外に出さないので、フォルダはバックアップから外す
public struct RecordingFolder: Sendable {
    public let directory: URL

    public init(directory: URL) {
        self.directory = directory
    }

    /// 録音 `id` の音声の置き場所。Watch はここに録音する
    public func audioURL(of id: JournalEntryId) -> URL {
        directory.appending(path: "\(id.rawValue).m4a")
    }

    private func infoURL(of id: JournalEntryId) -> URL {
        directory.appending(path: "\(id.rawValue).json")
    }

    /// フォルダを作る（あれば何もしない）。録音する前と、届いた録音を移す前に呼ぶ
    public func prepare() throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var directory = directory
        try directory.setResourceValues(values)
    }

    /// 録音を置く。音声は `audioURL(of:)` に書いてあるもの
    public func keep(_ recording: WatchRecording) throws {
        try prepare()
        try WatchLinkCoding.encode(recording).write(to: infoURL(of: recording.id), options: .atomic)
    }

    /// 届いた音声 `audio` をこのフォルダに移して、録音を置く（iPhone）。同じ録音をもう置いていれば何もしない
    /// （Watch は結果が届くまで送り直すので、文字にしているあいだに同じ録音が届くことがある。置いている音声を消すと、
    /// 文字にする途中で音声を読めなくなる）。途中まで置いた録音（音声だけ・添える情報だけ）は置き直す
    public func adopt(_ recording: WatchRecording, audio: URL) throws {
        guard !holds(recording.id) else { return }
        try prepare()
        let destination = audioURL(of: recording.id)
        try? FileManager.default.removeItem(at: destination)
        try FileManager.default.moveItem(at: audio, to: destination)
        try keep(recording)
    }

    /// 録音 `id` の音声と添える情報の両方を置いている
    func holds(_ id: JournalEntryId) -> Bool {
        hasAudio(id) && FileManager.default.fileExists(atPath: infoURL(of: id).path(percentEncoded: false))
    }

    /// 置いている録音を、録音した順に
    public func recordings() -> [WatchRecording] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path(percentEncoded: false))) ?? []
        return names.filter { $0.hasSuffix(".json") }
            .compactMap { name in
                (try? Data(contentsOf: directory.appending(path: name)))
                    .flatMap { WatchLinkCoding.decode(WatchRecording.self, from: $0) }
            }
            .sorted { ($0.recordedAt, $0.id.rawValue) < ($1.recordedAt, $1.id.rawValue) }
    }

    public func hasAudio(_ id: JournalEntryId) -> Bool {
        FileManager.default.fileExists(atPath: audioURL(of: id).path(percentEncoded: false))
    }

    /// 音声だけを消す
    public func removeAudio(of id: JournalEntryId) {
        try? FileManager.default.removeItem(at: audioURL(of: id))
    }

    /// 音声と添える情報を消す
    public func remove(_ id: JournalEntryId) {
        removeAudio(of: id)
        try? FileManager.default.removeItem(at: infoURL(of: id))
    }
}

// MARK: - Watch

extension RecordingFolder {
    /// iPhone に送る録音。結果が届いていない（音声が残っている）もの
    public func toSend() -> [WatchRecording] {
        recordings().filter { hasAudio($0.id) }
    }

    /// iPhone から結果が届いた。録音を消し、断られたなら知らせる理由を返す。
    /// もう消していた録音（同じ録音を送り直して、結果が2回届いた）なら、二度知らせないよう nil を返す
    public func resolve(_ outcome: RecordingOutcome) -> RecordingRefusal? {
        let known = FileManager.default.fileExists(atPath: infoURL(of: outcome.id).path(percentEncoded: false))
        remove(outcome.id)
        guard known, case .refused(_, let reason) = outcome else { return nil }
        return reason
    }
}

// MARK: - iPhone

/// iPhone が置いている録音を、録音した順に文字にして、いまの記録先に記入として書く（`writeWatchRecording`）。
/// 記入にした・断ったものは、結果を `tell` で Watch に返してから音声ごと消し、返した結果を返す。返す前に消すと、
/// そのあいだにアプリが止められたとき結果を返せなくなる（返したあとに止められたら、次に呼んだときに同じ結果をもう一度返す）。
/// 文字にできなかった・記録先に届かなかったものは残し、次に呼んだときに文字にし直す。
///
/// - `recordStore` はいまの記録先とその印。文字にするあいだにログイン・ログアウトすることがあるので、書く直前にも読み直す
/// - 録音したときの記録先がいまのものと違えば、文字にせずに断る（Issue #74）。セッションが終わっていたかは記録先が書くときに
///   決めるので、その断りは文字にしたあとになる。そのときも本文は書かずに捨てる
/// - `transcribe` は音声のファイルを端末の中で文字にする
@MainActor
@discardableResult
public func settleRecordings(
    in folder: RecordingFolder, recordStore: () -> (any Backend, RecordStoreId),
    transcribe: (URL) async -> Transcription, tell: (RecordingOutcome) -> Void
) async -> [RecordingOutcome] {
    var outcomes: [RecordingOutcome] = []
    for recording in folder.recordings() {
        guard let outcome = await settle(recording, in: folder, recordStore: recordStore, transcribe: transcribe) else {
            continue
        }
        tell(outcome)
        folder.remove(recording.id)
        outcomes.append(outcome)
    }
    return outcomes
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
    guard folder.hasAudio(recording.id) else { return nil }
    let body: String
    switch await transcribe(folder.audioURL(of: recording.id)) {
    case .unavailable: return nil
    case .unreadable: return .refused(id: recording.id, reason: .nothingHeard)
    case .text(let text): body = text.unwrap()
    }
    guard !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        return .refused(id: recording.id, reason: .nothingHeard)
    }
    let (backend, store) = recordStore()
    switch await writeWatchRecording(recording, body: body, tags: [], using: backend, recordStore: store) {
    case .success: return .written(id: recording.id)
    // 前に記入にした録音を Watch が送り直し、そのあいだに記入が削除された。記入にしたことに変わりはなく、
    // 削除した記入と同じ ID では書けない（ADR 0010）ので、やり直さない
    case .failure(.backend(.rejected(.journalEntryNotFound))): return .written(id: recording.id)
    case .failure(.recordStoreChanged): return .refused(id: recording.id, reason: .recordStoreChanged)
    case .failure(.backend(.rejected(.recordedAfterSessionEnded))):
        return .refused(id: recording.id, reason: .recordedAfterSessionEnded)
    case .failure(.backend(.rejected(.sessionNotFound))): return .refused(id: recording.id, reason: .sessionNotFound)
    // 記録先に届かなかった・ログインが切れた・保存できなかった・応答が読めなかった。やり直せば通りうるので残す
    // （ログインが切れたら、記録先がこの端末に替わり、次は記録先が替わったと断る）
    case .failure(.backend): return nil
    }
}
