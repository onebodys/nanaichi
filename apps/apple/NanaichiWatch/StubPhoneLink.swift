#if DEBUG
    import Foundation
    import NanaichiDevice
    import NanaichiDomain
    import NanaichiPresentation
    import NanaichiWatchLink
    import Synchronization

    /// XCUITest のための、ペアの iPhone の代わり。デバッグのビルドにだけある。
    /// watchOS のシミュレーターの XCUITest は iPhone のアプリを一緒に動かせないので、iPhone が Watch の頼みを通すのと
    /// 同じ `replyTo` を、メモリに置いたこの端末の記録先（iPhone の記録先と同じ実装）につなぐ
    ///
    /// - `NANAICHI_WATCH_PHONE`: `stub` なら届く iPhone、`unreachable` なら、前に受け取ったスナップショットだけを
    ///   残して届かなくなった iPhone の代わりにする。なければ実際の iPhone につなぐ
    /// - `NANAICHI_WATCH_PHONE_STARTS_AFTER`: 起動してから何秒後に、iPhone の側でセッションを始めたことにするか。
    ///   iPhone で操作した結果が Watch に届くのを確かめる
    /// - `NANAICHI_WATCH_PHONE_STARTED_AGO`: Watch で開始したセッションを、何秒前に始めたことにするか。そのあとの操作は今の時刻で
    ///   記録する（集中の 7 分を待たずに、切り替わりの振動や、ジャーナル・休憩の画面を確かめる）
    /// - `NANAICHI_MANUAL_ADVANCE`: 手動にするフェーズの切り替わり（iPhone のアプリと同じ）。切り替え待ちの画面を確かめる
    /// - `NANAICHI_WATCH_PHONE_LOSES_ANSWERS`: はじめの何回の開始・操作の頼みを、記録先には通したうえで答えを返さないか。
    ///   答えだけが返らなかったときに、Watch が今の様子を頼み直して確かめるのを見る
    /// - `NANAICHI_WATCH_PHONE_CURRENT_DELAY`: 今の様子の頼みに、何秒待ってから答えるか
    /// - `NANAICHI_WATCH_PHONE_LOSES_CURRENT`: はじめの何回の今の様子の頼みに、答えを返さないか。
    ///   届くようになった Watch が、今の様子を確かめ終えるまでボタンを押せなくし、確かめられなければ頼み直すのを見る
    /// - `NANAICHI_WATCH_PHONE_REACHABLE_AFTER_RECORDING`: `unreachable` の iPhone が、Watch が録音を送ろうとしてから何秒後に
    ///   届くようになるか。届かないあいだの録音が録音ボタンの数に入り、届いたあとに記入になって消えるのを見る（Issue #74）
    /// - `NANAICHI_WATCH_PHONE_ENDS_SILENTLY_AFTER`: 開始したセッション（Watch でも iPhone の代わりの側でも）を、何秒後に
    ///   Watch に知らせずに iPhone の側で終えるか。Watch が古い表示のまま録音し、セッションが終わっていたと断られるのを見る（Issue #74）
    /// - `NANAICHI_WATCH_PHONE_SETTLES_AFTER`: 届いた録音を、何秒待ってから記録先に書くか。操作の失敗と断られた録音の
    ///   知らせが重なるのを見る（Issue #74）
    /// - `NANAICHI_WATCH_PHONE_HEARS_ONLY_FIRST`: 最初の録音だけを文字にし、あとの録音は言葉がなかったことにする。
    ///   断られた知らせが2つ続けて出るのを、違う文言で見分ける（Issue #74）
    ///
    /// 録音は、iPhone のアプリと同じく `settleRecordings` で記録先に書く。文字にする代わりに、決まった本文にする
    final class StubPhoneLink: PhoneLink {
        private let backend: DeviceBackend
        private let reach: Mutex<PhoneReach>
        private let reachableAfterRecording: Mutex<Duration?>
        private let endsSilentlyAfter: Duration?
        private let hearsOnlyFirst: Bool
        private let settlesAfter: Duration?
        /// 最初に文字にした録音のファイル名
        private let firstHeard = Mutex<String?>(nil)
        private let recordings = AsyncStream<RecordingLinkEvent>.makeStream()
        /// `events()` で渡したストリーム。届くようになったことを、あとから知らせる
        private let continuation = Mutex<AsyncStream<PhoneLinkEvent>.Continuation?>(nil)
        /// iPhone の代わりが録音を置くフォルダ
        private let phoneFolder = RecordingFolder(
            directory: FileManager.default.temporaryDirectory.appending(path: "stub-phone-recordings-\(UUID().uuidString)"))
        private let startsAfter: Duration?
        private let recordStore = RecordStoreTag(
            store: RecordStoreId("stub"), generation: RecordStoreGeneration(launch: "stub", opened: 1))
        private let startedAgo: StartedAgoClock
        private let manualAdvance: Set<PhaseTransition>
        private let answersToLose: Mutex<Int>
        private let currentDelay: Duration?
        private let currentsToLose: Mutex<Int>

        init?(_ environment: [String: String], clock: @escaping @Sendable () -> Instant) {
            switch environment["NANAICHI_WATCH_PHONE"] {
            case "stub": reach = Mutex(.reachable)
            case "unreachable": reach = Mutex(.unreachable)
            default: return nil
            }
            reachableAfterRecording = Mutex(
                environment["NANAICHI_WATCH_PHONE_REACHABLE_AFTER_RECORDING"].flatMap(Double.init).map { .seconds($0) })
            endsSilentlyAfter = environment["NANAICHI_WATCH_PHONE_ENDS_SILENTLY_AFTER"].flatMap(Double.init).map {
                .seconds($0)
            }
            hearsOnlyFirst = environment["NANAICHI_WATCH_PHONE_HEARS_ONLY_FIRST"] != nil
            settlesAfter = environment["NANAICHI_WATCH_PHONE_SETTLES_AFTER"].flatMap(Double.init).map { .seconds($0) }
            let startedAgo = StartedAgoClock(
                behindMs: environment["NANAICHI_WATCH_PHONE_STARTED_AGO"].flatMap(Double.init).map { Int64($0 * 1000) } ?? 0,
                clock: clock)
            backend = DeviceBackend(location: .inMemory, clock: { startedAgo.read() })
            self.startedAgo = startedAgo
            startsAfter = environment["NANAICHI_WATCH_PHONE_STARTS_AFTER"].flatMap(Double.init).map { .seconds($0) }
            manualAdvance = Set(
                (environment["NANAICHI_MANUAL_ADVANCE"] ?? "").split(separator: ",")
                    .compactMap { PhaseTransition(rawValue: String($0)) })
            answersToLose = Mutex(environment["NANAICHI_WATCH_PHONE_LOSES_ANSWERS"].flatMap(Int.init) ?? 0)
            currentDelay = environment["NANAICHI_WATCH_PHONE_CURRENT_DELAY"].flatMap(Double.init).map { .seconds($0) }
            currentsToLose = Mutex(environment["NANAICHI_WATCH_PHONE_LOSES_CURRENT"].flatMap(Int.init) ?? 0)
        }

        func events() -> AsyncStream<PhoneLinkEvent> {
            let (stream, continuation) = AsyncStream<PhoneLinkEvent>.makeStream()
            self.continuation.withLock { $0 = continuation }
            Task { [self, backend, startsAfter, recordStore, startedAgo, manualAdvance, recordings] in
                if !manualAdvance.isEmpty {
                    var mode = AdvanceMode.allAuto
                    for transition in manualAdvance { mode[transition] = .manual }
                    _ = await backend.changeAdvanceMode(mode)
                }
                // iPhone が前に置いていった最新のスナップショット
                continuation.yield(.message(await replyTo(.current, using: backend, recordStore: recordStore)))
                continuation.yield(.reach(self.reach.withLock { $0 }))
                recordings.continuation.yield(.ready)
                guard let startsAfter else { return }
                try? await Task.sleep(for: startsAfter)
                // iPhone の画面で開始すると、iPhone は替わったスナップショットを Watch に知らせる
                let started = await backend.startSession(id: SessionEventId(UUID().uuidString.lowercased())!)
                startedAgo.started()
                switch started {
                case .success(let snapshot):
                    let received = Received(snapshot: snapshot, offset: await backend.clockOffset())
                    let message = PhoneMessage.snapshot(PhoneSnapshot(received: received, recordStore: recordStore))
                    continuation.yield(.message(message))
                    self.endSilently(message)
                case .failure: break
                }
            }
            return stream
        }

        func ask(_ message: WatchMessage) async -> PhoneMessage? {
            switch reach.withLock({ $0 }) {
            case .reachable:
                let answer = await replyTo(message, using: backend, recordStore: recordStore)
                switch message {
                case .start:
                    startedAgo.started()
                    endSilently(answer)
                    return losesAnswer() ? nil : answer
                case .operate: return losesAnswer() ? nil : answer
                case .current:
                    if let currentDelay { try? await Task.sleep(for: currentDelay) }
                    return Self.takeOne(currentsToLose) ? nil : answer
                case .vibration: return answer
                }
            case .unreachable: return nil
            }
        }
    }

    extension StubPhoneLink {
        func recordingEvents() -> AsyncStream<RecordingLinkEvent> { recordings.stream }

        /// 届く iPhone なら、録音を iPhone の代わりのフォルダに写し、記録先に書いて結果を返す。
        /// 届かないあいだは何もしない（OS が預かっていることにする。届くようになったら Watch が送り直す）
        func send(_ recording: WatchRecording, audio: URL) {
            guard reach.withLock({ $0 }) == .reachable else {
                becomeReachableLater()
                return
            }
            let arrived = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
            guard (try? FileManager.default.copyItem(at: audio, to: arrived)) != nil,
                (try? phoneFolder.adopt(recording, audio: arrived)) != nil
            else { return }
            try? FileManager.default.removeItem(at: arrived)
            Task { @MainActor [self, backend, recordStore, phoneFolder, recordings, settlesAfter] in
                if let settlesAfter { try? await Task.sleep(for: settlesAfter) }
                await settleRecordings(
                    in: phoneFolder, recordStore: { (backend, recordStore.store) },
                    transcribe: { self.transcribe($0) },
                    tell: { outcome in
                        recordings.continuation.yield(.outcome(outcome))
                        return true
                    })
            }
        }

        /// 文字にする代わりに、決まった本文にする（`NANAICHI_WATCH_PHONE_HEARS_ONLY_FIRST` なら、最初の録音のほかは空にする）
        private func transcribe(_ audio: URL) -> Transcription {
            let name = audio.lastPathComponent
            let first = firstHeard.withLock { first in
                if first == nil { first = name }
                return first
            }
            return .text(Sensitive(!hearsOnlyFirst || first == name ? "録音した" : ""))
        }

        /// 届かない iPhone が、決めた秒数のあとに届くようになる（1回だけ）。Watch は届くようになったら残っている録音を送り直す
        private func becomeReachableLater() {
            let after = reachableAfterRecording.withLock { after in
                defer { after = nil }
                return after
            }
            guard let after else { return }
            Task { [self] in
                try? await Task.sleep(for: after)
                reach.withLock { $0 = .reachable }
                continuation.withLock { _ = $0?.yield(.reach(.reachable)) }
                recordings.continuation.yield(.ready)
            }
        }

        /// 開始したセッションを、決めた秒数のあとに Watch に知らせずに終える
        fileprivate func endSilently(_ started: PhoneMessage) {
            guard let endsSilentlyAfter, case .snapshot(let snapshot) = started,
                case .session(_, _, let session, _) = snapshot.received.snapshot
            else { return }
            Task { [backend] in
                try? await Task.sleep(for: endsSilentlyAfter)
                _ = await backend.operateSession(
                    id: SessionEventId(UUID().uuidString.lowercased())!, kind: .end, session: session.id)
            }
        }

        /// 答えを返さない頼みが残っていれば、1つ使って true
        private func losesAnswer() -> Bool { Self.takeOne(answersToLose) }

        /// 残りの数が 0 より多ければ、1つ減らして true
        private static func takeOne(_ left: borrowing Mutex<Int>) -> Bool {
            left.withLock { left in
                guard left > 0 else { return false }
                left -= 1
                return true
            }
        }
    }

    /// 代わりの iPhone の記録先の時計。開始を記録するまでは `behindMs` だけ遅れ、開始したら今の時刻に戻る
    private final class StartedAgoClock: Sendable {
        private let behindMs: Mutex<Int64>
        private let clock: @Sendable () -> Instant

        init(behindMs: Int64, clock: @escaping @Sendable () -> Instant) {
            self.behindMs = Mutex(behindMs)
            self.clock = clock
        }

        func read() -> Instant { clock().adding(milliseconds: -behindMs.withLock { $0 }) }

        func started() { behindMs.withLock { $0 = 0 } }
    }
#endif
