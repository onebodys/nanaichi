import Foundation
import NanaichiDevice
import NanaichiDomain
import NanaichiPresentation
import Synchronization
import Testing

@testable import NanaichiWatchLink

// Watch の録音を iPhone で文字にして記入にする流れ（GLOSSARY の「録音」、Issue #74）。
// WatchConnectivity のファイルの転送は、Watch のフォルダの音声を iPhone の受け取り口に写すことで代える

private let t0 = Instant(iso8601: "2026-11-02T09:00:00.000Z")!

private final class TestClock: Sendable {
    private let now = Mutex(t0)
    func read() -> Instant { now.withLock { $0 } }
    func advance(seconds: Int64) { now.withLock { $0 = $0.adding(milliseconds: seconds * 1000) } }
}

private let store = RecordStoreTag(store: RecordStoreId("device"), generation: RecordStoreGeneration(launch: "l", opened: 1))

private func newId() -> JournalEntryId { JournalEntryId(UUID().uuidString.lowercased())! }

/// Watch と iPhone のフォルダと、iPhone の記録先
@MainActor
private final class Devices {
    let clock = TestClock()
    let backend: DeviceBackend
    let watch: RecordingFolder
    let phone: RecordingFolder
    /// WatchConnectivity が届いたファイルを置く、iPhone の受け取り口
    let inbox: URL
    /// iPhone のいまの記録先の印
    var phoneStore = store.store
    /// iPhone が Watch に返した結果
    var told: [RecordingOutcome] = []
    /// iPhone が Watch に結果を返せるか（WatchConnectivity が動いているか）
    var canTell = true
    private let root: URL

    init() throws {
        root = FileManager.default.temporaryDirectory.appending(path: "recording-tests-\(UUID().uuidString)")
        watch = RecordingFolder(directory: root.appending(path: "watch"))
        phone = RecordingFolder(directory: root.appending(path: "phone"))
        inbox = root.appending(path: "inbox")
        try FileManager.default.createDirectory(at: inbox, withIntermediateDirectories: true)
        let clock = clock
        backend = DeviceBackend(location: .inMemory, clock: { clock.read() })
    }

    deinit { try? FileManager.default.removeItem(at: root) }

    /// iPhone の記録先でセッションを始め、Watch が受け取るスナップショット
    func start() async throws -> PhoneSnapshot {
        let snapshot = try await backend.startSession(id: SessionEventId(UUID().uuidString.lowercased())!).get()
        return PhoneSnapshot(received: Received(snapshot: snapshot, offset: await backend.clockOffset()), recordStore: store)
    }

    /// Watch で `shown` を出しているあいだに録音して、✓ で送る（音声を書いてフォルダに置く）
    func record(shown: PhoneSnapshot) throws -> WatchRecording {
        let recording = WatchRecording.starting(shown: .loaded(shown), deviceNow: clock.read(), newId: newId)!
        try watch.prepare()
        try Data("音声".utf8).write(to: watch.audioURL(of: recording.id))
        try watch.keep(recording)
        return recording
    }

    /// WatchConnectivity が Watch の送る録音を iPhone に届ける
    func transfer() throws {
        for recording in watch.toSend() { try arrive(recording) }
    }

    /// Watch の録音 `recording` の音声が iPhone の受け取り口に届き、iPhone がフォルダに移す。
    /// WatchConnectivity は、受け取った関数から戻ると受け取り口のファイルを消す
    func arrive(_ recording: WatchRecording) throws {
        let arrived = inbox.appending(path: UUID().uuidString)
        try FileManager.default.copyItem(at: watch.audioURL(of: recording.id), to: arrived)
        try phone.adopt(recording, audio: arrived)
        try? FileManager.default.removeItem(at: arrived)
    }

    /// iPhone が置いている録音を文字にして書く
    func settle(transcribe: (URL) async -> Transcription = { _ in .text(Sensitive("録音した")) }) async
        -> [RecordingOutcome]
    {
        await settle(using: backend, transcribe: transcribe)
    }

    /// iPhone が置いている録音を、記録先 `using` で文字にして書く
    func settle(using backend: any Backend, transcribe: (URL) async -> Transcription = { _ in .text(Sensitive("録音した")) })
        async -> [RecordingOutcome]
    {
        await settleRecordings(
            in: phone, recordStore: { (backend, phoneStore) }, transcribe: transcribe,
            tell: { outcome in
                guard self.canTell else { return false }
                self.told.append(outcome)
                return true
            }
        ).map(\.outcome)
    }

    /// Watch が結果を受け取る。知らせる理由を返す
    func deliver(_ outcomes: [RecordingOutcome]) -> [RecordingRefusal] {
        outcomes.compactMap(watch.resolve)
    }

    func entries() async throws -> [JournalEntry] {
        try await backend.getTimeline(before: nil).get().sessions.flatMap(\.entries)
    }

    /// どちらかの端末に残っている音声のファイル
    func audioFiles() -> [String] {
        [watch.directory, phone.directory, inbox].flatMap { directory in
            ((try? FileManager.default.contentsOfDirectory(atPath: directory.path(percentEncoded: false))) ?? [])
                .filter { !$0.hasSuffix(".json") }
        }
    }
}

private func sessionId(_ shown: PhoneSnapshot) -> SessionId? {
    guard case .session(_, _, let session, _) = shown.received.snapshot else { return nil }
    return session.id
}

@Test("Watch の録音を iPhone で文字にすると、録音したときのセッションのジャーナル記入として録音した時刻で記録され、音声のファイルはどちらの端末にも残らない")
@MainActor
func recordingBecomesEntry() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    devices.clock.advance(seconds: 30)
    let recording = try devices.record(shown: shown)
    devices.clock.advance(seconds: 40)

    try devices.transfer()
    let outcomes = await devices.settle()
    let notices = devices.deliver(outcomes)

    #expect(outcomes == [.written(id: recording.id)])
    #expect(devices.told == outcomes)
    #expect(notices.isEmpty)
    let entry = try #require(try await devices.entries().first)
    #expect(entry.id == recording.id)
    #expect(entry.sessionId == sessionId(shown))
    #expect(entry.writtenAt == t0.adding(milliseconds: 30_000))
    #expect(entry.body.unwrap() == "録音した")
    #expect(devices.audioFiles().isEmpty)
    #expect(devices.watch.recordings().isEmpty)
    #expect(devices.phone.recordings().isEmpty)
}

@Test("セッションが終わったあとの録音は記入にならず、音声のファイルはどちらの端末にも残らず、Watch に一度だけ知らせる")
@MainActor
func recordingAfterSessionEndedIsRefused() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    devices.clock.advance(seconds: 60)
    // iPhone で終えたことが Watch に届く前に録音した
    _ = await devices.backend.operateSession(
        id: SessionEventId(UUID().uuidString.lowercased())!, kind: .end, session: sessionId(shown)!)
    devices.clock.advance(seconds: 1)
    let recording = try devices.record(shown: shown)

    try devices.transfer()
    let outcomes = await devices.settle()
    let notices = devices.deliver(outcomes)
    // 同じ結果がもう一度届いても（送り直した録音の結果）、二度は知らせない
    let again = devices.deliver(outcomes)

    #expect(outcomes == [.refused(id: recording.id, reason: .recordedAfterSessionEnded)])
    #expect(notices == [.recordedAfterSessionEnded])
    #expect(again.isEmpty)
    #expect(recordingRefusalMessageOf(notices[0]) == "録音を記入にできませんでした。セッションが終わっていました。")
    #expect(try await devices.entries().isEmpty)
    #expect(devices.audioFiles().isEmpty)
    #expect(devices.watch.recordings().isEmpty)
}

@Test("録音したあとに iPhone の記録先が替わっていたら、文字にせずに断り、音声のファイルはどちらの端末にも残らない")
@MainActor
func recordingForAnotherRecordStoreIsRefusedWithoutTranscribing() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    let recording = try devices.record(shown: shown)
    // ログインした
    devices.phoneStore = RecordStoreId("account")
    let transcribed = Mutex(0)

    try devices.transfer()
    let outcomes = await devices.settle { _ in
        transcribed.withLock { $0 += 1 }
        return .text(Sensitive("録音した"))
    }
    let notices = devices.deliver(outcomes)

    #expect(outcomes == [.refused(id: recording.id, reason: .recordStoreChanged)])
    #expect(notices == [.recordStoreChanged])
    #expect(transcribed.withLock { $0 } == 0)
    #expect(try await devices.entries().isEmpty)
    #expect(devices.audioFiles().isEmpty)
}

@Test("文字にしているあいだに iPhone の記録先が替わったら、書かずに断り、音声のファイルはどちらの端末にも残らない")
@MainActor
func recordStoreChangedWhileTranscribing() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    let recording = try devices.record(shown: shown)

    try devices.transfer()
    let outcomes = await devices.settle { _ in
        devices.phoneStore = RecordStoreId("account")
        return .text(Sensitive("録音した"))
    }
    _ = devices.deliver(outcomes)

    #expect(outcomes == [.refused(id: recording.id, reason: .recordStoreChanged)])
    #expect(try await devices.entries().isEmpty)
    #expect(devices.audioFiles().isEmpty)
}

@Test("録音したセッションが iPhone のいまの記録先にないときは、記入にせず断る")
@MainActor
func recordingForUnknownSessionIsRefused() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    let recorded = try devices.record(shown: shown)
    // 録音したときのセッションが記録にない（ログインして取り込み、この端末から消したあとに戻ったなど）
    let recording = WatchRecording(
        id: recorded.id, recordedAt: recorded.recordedAt, session: SessionId(UUID().uuidString.lowercased())!,
        recordStore: recorded.recordStore)
    try devices.watch.keep(recording)

    try devices.transfer()
    let outcomes = await devices.settle()
    _ = devices.deliver(outcomes)

    #expect(outcomes == [.refused(id: recording.id, reason: .sessionNotFound)])
    #expect(devices.audioFiles().isEmpty)
}

@Test("言葉を聞き取れなかった録音は記入にせず断り、音声のファイルはどちらの端末にも残らない")
@MainActor
func silentRecordingIsRefused() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    let recording = try devices.record(shown: shown)

    try devices.transfer()
    let outcomes = await devices.settle { _ in .text(Sensitive(" \n")) }
    _ = devices.deliver(outcomes)

    #expect(outcomes == [.refused(id: recording.id, reason: .nothingHeard)])
    #expect(try await devices.entries().isEmpty)
    #expect(devices.audioFiles().isEmpty)
}

@Test("音声を読めなかった録音は記入にせず断り、文字にし直さずに音声のファイルを消す")
@MainActor
func unreadableRecordingIsRefused() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    let recording = try devices.record(shown: shown)

    try devices.transfer()
    let outcomes = await devices.settle { _ in .unreadable }
    _ = devices.deliver(outcomes)

    #expect(outcomes == [.refused(id: recording.id, reason: .nothingHeard)])
    #expect(devices.audioFiles().isEmpty)
    #expect(devices.phone.recordings().isEmpty)
}

@Test("iPhone に届かないあいだの録音は Watch に残って数に入り、届いて記入になると数から消える")
@MainActor
func recordingKeptUntilPhoneIsReachable() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    let first = try devices.record(shown: shown)
    devices.clock.advance(seconds: 20)
    let second = try devices.record(shown: shown)

    #expect(devices.watch.recordings().map(\.id) == [first.id, second.id])
    #expect(devices.watch.toSend().map(\.id) == [first.id, second.id])

    // 届くようになり、iPhone に届いた。結果が届くまでは、Watch の数に残り、音声も残る（送り直せるように）
    try devices.transfer()
    #expect(devices.watch.recordings().count == 2)
    #expect(devices.watch.toSend().map(\.id) == [first.id, second.id])

    let outcomes = await devices.settle()
    _ = devices.deliver(outcomes)

    #expect(outcomes == [.written(id: first.id), .written(id: second.id)])
    #expect(devices.watch.recordings().isEmpty)
    #expect(try await devices.entries().map(\.id).sorted { $0.rawValue < $1.rawValue }
        == [first.id, second.id].sorted { $0.rawValue < $1.rawValue })
    #expect(devices.audioFiles().isEmpty)
}

@Test("文字にできなかった録音は iPhone に音声を残し、あとで文字にし直すと記入になって消える")
@MainActor
func untranscribedRecordingIsKeptAndRetried() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    let recording = try devices.record(shown: shown)

    try devices.transfer()
    // 言語のモデルがまだない
    let first = await devices.settle { _ in .unavailable }

    #expect(first.isEmpty)
    #expect(devices.phone.hasAudio(recording.id))
    #expect(devices.watch.recordings().count == 1)

    devices.clock.advance(seconds: 120)
    let outcomes = await devices.settle()
    _ = devices.deliver(outcomes)

    #expect(outcomes == [.written(id: recording.id)])
    #expect(try await devices.entries().map(\.writtenAt) == [recording.recordedAt])
    #expect(devices.audioFiles().isEmpty)
    #expect(devices.watch.recordings().isEmpty)
}

@Test("記録先に届かなかった録音は iPhone に音声を残し、届くようになったら記入にする")
@MainActor
func unreachableRecordStoreKeepsRecording() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    let recording = try devices.record(shown: shown)
    let offline = RejectingRecordedWrites(base: devices.backend, error: .unreachable)

    try devices.transfer()
    let first = await devices.settle(using: offline)

    #expect(first.isEmpty)
    #expect(devices.phone.hasAudio(recording.id))

    let outcomes = await devices.settle()
    _ = devices.deliver(outcomes)

    #expect(outcomes == [.written(id: recording.id)])
    #expect(devices.audioFiles().isEmpty)
}

@Test("同じ録音が送り直されて2回届いても、記入は1件で、Watch には一度も知らせない")
@MainActor
func recordingDeliveredTwice() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    let recording = try devices.record(shown: shown)

    try devices.transfer()
    let first = await devices.settle()
    // 結果が Watch に届く前に、Watch がつながり直して同じ録音を送り直した
    try devices.transfer()
    let second = await devices.settle()
    let notices = devices.deliver(first + second)

    #expect(first == [.written(id: recording.id)])
    #expect(second == [.written(id: recording.id)])
    #expect(notices.isEmpty)
    #expect(try await devices.entries().count == 1)
    #expect(devices.audioFiles().isEmpty)
}

@Test("文字にしているあいだに同じ録音がまた届いても、文字にしている音声を消さず、記入は1件")
@MainActor
func recordingArrivesAgainWhileTranscribing() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    let recording = try devices.record(shown: shown)
    try devices.transfer()
    var transcribed: Data?

    let outcomes = await devices.settle { audio in
        // 中身の違う音声で届けて、置いている音声が置き換わらない（一度も消えない）ことを見分ける
        let resent = devices.inbox.appending(path: UUID().uuidString)
        try? Data("送り直した音声".utf8).write(to: resent)
        try? devices.phone.adopt(recording, audio: resent)
        try? FileManager.default.removeItem(at: resent)
        transcribed = try? Data(contentsOf: audio)
        return .text(Sensitive("録音した"))
    }

    #expect(transcribed == Data("音声".utf8))
    #expect(outcomes == [.written(id: recording.id)])
    #expect(try await devices.entries().count == 1)
    #expect(devices.phone.recordings().isEmpty)
}

@Test("記入にした録音を Watch が送り直すあいだに記入が削除されても、書き直さずに記入にしたと返し、音声のファイルは残らない")
@MainActor
func resentRecordingWhoseEntryWasDeleted() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    let recording = try devices.record(shown: shown)
    try devices.transfer()
    _ = await devices.settle()
    // 結果が Watch に届く前に、Web でその記入を削除し、Watch が同じ録音を送り直した
    _ = await devices.backend.deleteJournalEntry(id: recording.id)
    try devices.transfer()

    let outcomes = await devices.settle()
    _ = devices.deliver(outcomes)

    #expect(outcomes == [.written(id: recording.id)])
    #expect(try await devices.entries().isEmpty)
    #expect(devices.audioFiles().isEmpty)
    #expect(devices.phone.recordings().isEmpty)
}

@Test("iPhone が届いた録音を置けなかったら、Watch は音声を残し、つながり直して送り直すと記入になる")
@MainActor
func recordingLostOnPhoneIsResent() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    let recording = try devices.record(shown: shown)
    // 転送は終わったが、iPhone は受け取り口から移せなかった（WatchConnectivity が受け取り口のファイルを消した）

    let first = await devices.settle()

    #expect(first.isEmpty)
    #expect(devices.watch.toSend().map(\.id) == [recording.id])

    try devices.transfer()
    let outcomes = await devices.settle()
    _ = devices.deliver(outcomes)

    #expect(outcomes == [.written(id: recording.id)])
    #expect(devices.watch.recordings().isEmpty)
    #expect(devices.audioFiles().isEmpty)
}

@Test("iPhone は録音の結果を Watch に返してから、置いている音声を消す")
@MainActor
func outcomeIsToldBeforeAudioIsRemoved() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    let recording = try devices.record(shown: shown)
    try devices.transfer()
    var heldWhenTold: [Bool] = []

    await settleRecordings(
        in: devices.phone, recordStore: { (devices.backend, devices.phoneStore) },
        transcribe: { _ in .text(Sensitive("録音した")) },
        tell: {
            heldWhenTold.append(devices.phone.hasAudio($0.id))
            return true
        })

    #expect(heldWhenTold == [true])
    #expect(!devices.phone.hasAudio(recording.id))
}

@Test("セッション中の録音が、iPhone に届く前にセッションが終わっても、終わったセッションの記入として録音した時刻で書かれ、音声のファイルはどちらの端末にも残らない")
@MainActor
func recordingArrivesAfterSessionEnded() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    devices.clock.advance(seconds: 30)
    let recording = try devices.record(shown: shown)
    devices.clock.advance(seconds: 30)
    _ = await devices.backend.operateSession(
        id: SessionEventId(UUID().uuidString.lowercased())!, kind: .end, session: sessionId(shown)!)
    devices.clock.advance(seconds: 60)

    try devices.transfer()
    let outcomes = await devices.settle()
    _ = devices.deliver(outcomes)

    #expect(outcomes == [.written(id: recording.id)])
    let entry = try #require(try await devices.entries().first)
    #expect(entry.sessionId == sessionId(shown))
    #expect(entry.writtenAt == recording.recordedAt)
    #expect(devices.audioFiles().isEmpty)
}

@Test("残っている録音が2件あり、1件目を文字にできず2件目を記入にしたら、2件目だけをどちらの端末からも消す")
@MainActor
func onlySettledRecordingIsRemoved() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    let first = try devices.record(shown: shown)
    devices.clock.advance(seconds: 20)
    let second = try devices.record(shown: shown)

    try devices.transfer()
    let outcomes = await devices.settle { audio in
        audio == devices.phone.audioURL(of: first.id) ? .unavailable : .text(Sensitive("録音した"))
    }
    _ = devices.deliver(outcomes)

    #expect(outcomes == [.written(id: second.id)])
    #expect(devices.phone.recordings().map(\.id) == [first.id])
    #expect(devices.phone.hasAudio(first.id))
    #expect(devices.watch.recordings().map(\.id) == [first.id])
    #expect(!devices.phone.hasAudio(second.id))
    #expect(!devices.watch.hasAudio(second.id))
}

@Test("iPhone が Watch に結果を返せないあいだは、記入にした録音も消さずに残し、返せるようになったら返して消す")
@MainActor
func recordingKeptUntilOutcomeCanBeTold() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    let recording = try devices.record(shown: shown)
    try devices.transfer()
    devices.canTell = false

    let first = await devices.settle()

    #expect(first.isEmpty)
    #expect(devices.phone.hasAudio(recording.id))
    #expect(try await devices.entries().count == 1)

    devices.canTell = true
    let outcomes = await devices.settle()
    _ = devices.deliver(outcomes)

    #expect(outcomes == [.written(id: recording.id)])
    #expect(try await devices.entries().count == 1)
    #expect(devices.audioFiles().isEmpty)
}

@Test("文字にした本文が空白（U+FEFF を含む）だけなら断り、長すぎれば記入の上限で切って書く")
@MainActor
func transcribedBodyFollowsEntryRules() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    let blank = try devices.record(shown: shown)
    devices.clock.advance(seconds: 1)
    let long = try devices.record(shown: shown)

    try devices.transfer()
    let outcomes = await devices.settle { audio in
        audio == devices.phone.audioURL(of: blank.id)
            ? .text(Sensitive("\u{FEFF}")) : .text(Sensitive(String(repeating: "あ", count: 10_001)))
    }

    #expect(outcomes == [.refused(id: blank.id, reason: .nothingHeard), .written(id: long.id)])
    #expect(try await devices.entries().map { $0.body.unwrap().count } == [10_000])
}

@Test("記録先がやり直しても受け付けない理由で断ったら残さずに断り、短い時間に多すぎたと断ったら残してあとで書き直す")
@MainActor
func rejectionsAreSettledOrKept() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    let recording = try devices.record(shown: shown)
    try devices.transfer()

    let limited = await devices.settle(
        using: RejectingRecordedWrites(base: devices.backend, error: .rejected(.rateLimited)))
    #expect(limited.isEmpty)
    #expect(devices.phone.hasAudio(recording.id))

    let invalid = await devices.settle(
        using: RejectingRecordedWrites(base: devices.backend, error: .rejected(.invalidRequest)))
    _ = devices.deliver(invalid)

    #expect(invalid == [.refused(id: recording.id, reason: .notWritable)])
    #expect(devices.audioFiles().isEmpty)
}

@Test("ログインが切れた（401）録音は残してあとで書き直し、許可リストから外れた（403）録音は記録先が替わらないので残さずに断る")
@MainActor
func signedOutIsKeptButEmailNotAllowedIsRefused() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    let recording = try devices.record(shown: shown)
    try devices.transfer()

    let signedOut = await devices.settle(
        using: RejectingRecordedWrites(base: devices.backend, error: .rejected(.unauthenticated)))
    #expect(signedOut.isEmpty)
    #expect(devices.phone.hasAudio(recording.id))

    let notAllowed = await devices.settle(
        using: RejectingRecordedWrites(base: devices.backend, error: .rejected(.emailNotAllowed)))
    _ = devices.deliver(notAllowed)

    #expect(notAllowed == [.refused(id: recording.id, reason: .notWritable)])
    #expect(devices.audioFiles().isEmpty)
}

@Test("音声のない録音だけを消し、音声と添える情報がそろった録音は消さない")
func removeIfAudioMissing() throws {
    let root = FileManager.default.temporaryDirectory.appending(path: "recording-missing-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let folder = RecordingFolder(directory: root)
    let session = SessionId(UUID().uuidString.lowercased())!
    let complete = WatchRecording(id: newId(), recordedAt: t0, session: session, recordStore: store.store)
    let infoOnly = WatchRecording(id: newId(), recordedAt: t0, session: session, recordStore: store.store)
    try folder.prepare()
    try Data("音声".utf8).write(to: folder.audioURL(of: complete.id))
    try folder.keep(complete)
    try folder.keep(infoOnly)

    #expect(!folder.removeIfAudioMissing(complete.id))
    #expect(folder.removeIfAudioMissing(infoOnly.id))
    #expect(folder.recordings() == [complete])
}

@Test("録音のフォルダはバックアップから外す")
@MainActor
func recordingFolderIsExcludedFromBackup() throws {
    let devices = try Devices()
    try devices.phone.prepare()

    let values = try devices.phone.directory.resourceValues(forKeys: [.isExcludedFromBackupKey])
    #expect(values.isExcludedFromBackup == true)
}

@Test("音声と添える情報がそろっていない録音（録音中・置く途中・消す途中に止められた）は、起動したときに消し、そろった録音は残す")
@MainActor
func incompleteRecordingsAreRemoved() throws {
    let devices = try Devices()
    let folder = devices.watch
    let complete = WatchRecording(id: newId(), recordedAt: t0, session: SessionId(UUID().uuidString.lowercased())!, recordStore: store.store)
    let infoOnly = WatchRecording(id: newId(), recordedAt: t0, session: complete.session, recordStore: store.store)
    let audioOnly = newId()
    try folder.prepare()
    try Data("音声".utf8).write(to: folder.audioURL(of: complete.id))
    try folder.keep(complete)
    try folder.keep(infoOnly)
    try Data("音声".utf8).write(to: folder.audioURL(of: audioOnly))

    folder.removeIncomplete()

    #expect(folder.recordings() == [complete])
    #expect(folder.hasAudio(complete.id))
    #expect(!folder.hasAudio(audioOnly))
    #expect(devices.audioFiles() == ["\(complete.id.rawValue).m4a"])
}

@Test("届いた録音を置くのと、記入にした録音を消すのが別のスレッドで重なっても、音声だけ・添える情報だけが残らない")
func adoptAndRemoveDoNotLeaveHalfRecordings() throws {
    let root = FileManager.default.temporaryDirectory.appending(path: "recording-race-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let folder = RecordingFolder(directory: root.appending(path: "phone"))
    let inbox = root.appending(path: "inbox")
    try FileManager.default.createDirectory(at: inbox, withIntermediateDirectories: true)
    let recording = WatchRecording(
        id: newId(), recordedAt: t0, session: SessionId(UUID().uuidString.lowercased())!, recordStore: store.store)
    var halves = 0
    for _ in 0..<100 {
        // WatchConnectivity のキューで送り直しが届くのと、メインアクターで記入にした録音を消すのが重なる
        DispatchQueue.concurrentPerform(iterations: 32) { index in
            if index.isMultiple(of: 2) {
                let arrived = inbox.appending(path: UUID().uuidString)
                try? Data("音声".utf8).write(to: arrived)
                try? folder.adopt(recording, audio: arrived)
                try? FileManager.default.removeItem(at: arrived)
            } else {
                folder.remove(recording.id)
            }
        }
        if folder.recordings().isEmpty == folder.hasAudio(recording.id) { halves += 1 }
        folder.remove(recording.id)
    }
    #expect(halves == 0, "音声と添える情報の片方だけが残った")
}

@Test("録音した時刻にセッションが終わっている（終了した・自動終了の時刻を過ぎた）スナップショットでは、録音を始めない")
@MainActor
func recordingDoesNotStartForEndedSession() async throws {
    let devices = try Devices()
    let shown = try await devices.start()
    // 開いたままのセッションも、自動終了の時刻（最後の記入・操作から58分）を過ぎれば終わっている
    #expect(WatchRecording.starting(shown: .loaded(shown), deviceNow: t0.adding(milliseconds: 2 * 3_600_000), newId: newId) == nil)

    let ended = try await devices.backend.operateSession(
        id: SessionEventId(UUID().uuidString.lowercased())!, kind: .end, session: sessionId(shown)!
    ).get()
    let endedShown = PhoneSnapshot(
        received: Received(snapshot: ended, offset: ClockOffset(serverAheadMs: 0)), recordStore: store)

    #expect(WatchRecording.starting(shown: .loaded(endedShown), deviceNow: t0, newId: newId) == nil)
}

@Test("録音は最後に受け取ったスナップショットがセッション中のときだけ始められ、そのセッションと記録先と、記録先の時刻の見積もりを添える")
func recordingStartsOnlyInSession() {
    let session = Session.start(
        id: SessionId("9b6f6c1e-0d0f-4c5e-9d55-8f0f6b1f2a10")!,
        startEventId: SessionEventId("1d1e6c3a-6a4b-4f7e-8e0c-2b9a7f3c5d11")!, now: t0, advanceModeChanges: [])
    let snapshot = SessionSnapshot.session(
        serverTime: t0, revision: Revision(1)!, session: session, state: session.stateAt(t0))
    // 記録先の時計は Watch より 2 秒進んでいる
    let shown = PhoneSnapshot(
        received: Received(snapshot: snapshot, offset: ClockOffset(serverAheadMs: 2_000)), recordStore: store)
    let id = newId()

    let recording = WatchRecording.starting(shown: .loaded(shown), deviceNow: t0.adding(milliseconds: 5_000)) { id }

    #expect(
        recording
            == WatchRecording(id: id, recordedAt: t0.adding(milliseconds: 7_000), session: session.id, recordStore: store.store))
    let noSession = PhoneSnapshot(
        received: Received(snapshot: .noSession(serverTime: t0, revision: Revision(1)!), offset: ClockOffset(serverAheadMs: 0)),
        recordStore: store)
    #expect(WatchRecording.starting(shown: .loaded(noSession), deviceNow: t0, newId: newId) == nil)
    #expect(WatchRecording.starting(shown: .waiting, deviceNow: t0, newId: newId) == nil)
}

@Test("録音の残り秒は 60 秒から数え、秒の途中は切り上げ、60 秒で 0 になる")
func recordingRemaining() {
    #expect(recordingRemainingSeconds(startedAt: t0, deviceNow: t0) == 60)
    #expect(recordingRemainingSeconds(startedAt: t0, deviceNow: t0.adding(milliseconds: 1)) == 60)
    #expect(recordingRemainingSeconds(startedAt: t0, deviceNow: t0.adding(milliseconds: 1_000)) == 59)
    #expect(recordingRemainingSeconds(startedAt: t0, deviceNow: t0.adding(milliseconds: 59_001)) == 1)
    #expect(recordingRemainingSeconds(startedAt: t0, deviceNow: t0.adding(milliseconds: 60_000)) == 0)
    #expect(recordingRemainingSeconds(startedAt: t0, deviceNow: t0.adding(milliseconds: 61_000)) == 0)
}

@Test("録音の結果は送る形にして戻しても同じ")
func recordingOutcomeCoding() {
    for outcome in [RecordingOutcome.written(id: newId()), .refused(id: newId(), reason: .recordStoreChanged)] {
        #expect(WatchLinkCoding.decode(RecordingOutcome.self, from: WatchLinkCoding.encode(outcome)) == outcome)
    }
}

/// 録音から来た記入だけを `error` で断る記録先
private struct RejectingRecordedWrites: Backend {
    let base: DeviceBackend
    let error: BackendError

    func writeRecordedJournalEntry(id: JournalEntryId, body: String, tags: [TagName], recording: Recording) async
        -> Result<JournalEntry, BackendError>
    { .failure(error) }

    func getCurrentSession() async -> Result<SessionSnapshot, BackendError> { await base.getCurrentSession() }
    func startSession(id: SessionEventId) async -> Result<SessionSnapshot, BackendError> {
        await base.startSession(id: id)
    }
    func operateSession(id: SessionEventId, kind: SessionOperationKind, session: SessionId) async
        -> Result<SessionSnapshot, BackendError>
    { await base.operateSession(id: id, kind: kind, session: session) }
    func writeJournalEntry(id: JournalEntryId, body: String, tags: [TagName]) async
        -> Result<JournalEntry, BackendError>
    { await base.writeJournalEntry(id: id, body: body, tags: tags) }
    func editJournalEntry(id: JournalEntryId, body: String, tags: [TagName]) async
        -> Result<JournalEntry, BackendError>
    { await base.editJournalEntry(id: id, body: body, tags: tags) }
    func deleteJournalEntry(id: JournalEntryId) async -> Result<DeletedJournalEntry, BackendError> {
        await base.deleteJournalEntry(id: id)
    }
    func getTimeline(before: Instant?) async -> Result<TimelinePage, BackendError> {
        await base.getTimeline(before: before)
    }
    func getTags() async -> Result<TagList, BackendError> { await base.getTags() }
    func getTagUsage() async -> Result<TagUsageList, BackendError> { await base.getTagUsage() }
    func deleteTag(name: TagName, deletion: TagDeletion) async -> Result<DeletedTag, BackendError> {
        await base.deleteTag(name: name, deletion: deletion)
    }
    func getStats(period: StatsPeriod, timeZone: TimeZoneName) async -> Result<StatsReport, BackendError> {
        await base.getStats(period: period, timeZone: timeZone)
    }
    func getJournalCalendar(month: JournalMonth, timeZone: TimeZoneName) async
        -> Result<JournalCalendar, BackendError>
    { await base.getJournalCalendar(month: month, timeZone: timeZone) }
    func getEntriesOnDate(date: LocalDate, timeZone: TimeZoneName) async -> Result<EntriesOnDate, BackendError> {
        await base.getEntriesOnDate(date: date, timeZone: timeZone)
    }
    func getEntriesWithTag(tag: TagName, before: Instant?) async -> Result<TaggedEntriesPage, BackendError> {
        await base.getEntriesWithTag(tag: tag, before: before)
    }
    func getAdvanceMode() async -> Result<AdvanceMode, BackendError> { await base.getAdvanceMode() }
    func changeAdvanceMode(_ mode: AdvanceMode) async -> Result<AdvanceMode, BackendError> {
        await base.changeAdvanceMode(mode)
    }
    func subscribe() async -> AsyncStream<SyncEvent> { await base.subscribe() }
    func checkSyncConnection() async { await base.checkSyncConnection() }
    func clockOffset() async -> ClockOffset { await base.clockOffset() }
}
