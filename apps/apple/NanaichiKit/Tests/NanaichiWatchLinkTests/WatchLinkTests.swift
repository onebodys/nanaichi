import Foundation
import NanaichiDevice
import NanaichiDomain
import NanaichiPresentation
import Synchronization
import Testing

@testable import NanaichiWatchLink

private let t0 = Instant(iso8601: "2026-11-02T09:00:00.000Z")!

/// 進められる時計。iPhone の記録先がワークフローに渡す時刻
private final class TestClock: Sendable {
    private let now = Mutex(t0)
    func read() -> Instant { now.withLock { $0 } }
    func advance(minutes: Int64) { advance(seconds: minutes * 60) }
    func advance(seconds: Int64) { now.withLock { $0 = $0.adding(milliseconds: seconds * 1000) } }
}

private func eventId() -> SessionEventId { SessionEventId(UUID().uuidString.lowercased())! }

/// iPhone の記録先（この端末の記録先をメモリに置いたもの）
private func phoneBackend(_ clock: TestClock) -> DeviceBackend {
    DeviceBackend(location: .inMemory, clock: { clock.read() })
}

/// iPhone が起動 `launch` の中で `opened` 番目に開いた記録先 `store` の印
private func tag(_ store: String, opened: Int, launch: String = "launch") -> RecordStoreTag {
    RecordStoreTag(store: RecordStoreId(store), generation: RecordStoreGeneration(launch: launch, opened: opened))
}

private let store = tag("device", opened: 1)

private func snapshotOf(_ reply: PhoneMessage) -> SessionSnapshot? {
    guard case .snapshot(let snapshot) = reply else { return nil }
    return snapshot.received.snapshot
}

private func stateOf(_ reply: PhoneMessage) -> TimerState? {
    guard case .session(_, _, _, let state) = snapshotOf(reply) else { return nil }
    return state
}

/// Watch が `reply` を受け取ってから操作するときの、画面に出しているセッション
private func sessionOf(_ reply: PhoneMessage) -> SessionId? {
    guard case .session(_, _, let session, _) = snapshotOf(reply) else { return nil }
    return session.id
}

/// Watch が画面に出しているセッション `session` で `kind` を頼む
private func operate(_ kind: SessionOperationKind, _ session: SessionId?, id: SessionEventId = eventId())
    -> WatchMessage
{
    .operate(id: id, kind: kind, session: session!, recordStore: store.store)
}

@Test("Watch で開始すると iPhone の記録先でセッションが始まり、始まったスナップショットが Watch に返る")
func startFromWatch() async throws {
    let clock = TestClock()
    let backend = phoneBackend(clock)
    let reply = await replyTo(.start(id: eventId(), recordStore: store.store), using: backend, recordStore: store)
    guard case .focus(let focus) = stateOf(reply) else {
        Issue.record("集中になっていない: \(reply)")
        return
    }
    #expect(focus.round == 1 && focus.setNumber == 1)
    #expect(focus.remainingSeconds == 7 * 60)
    guard case .session(_, _, let recorded, _) = try await backend.getCurrentSession().get(),
        case .session(_, _, let returned, _) = snapshotOf(reply)
    else {
        Issue.record("iPhone の記録先にセッションがない")
        return
    }
    #expect(recorded == returned)
}

@Test("届いたか確かめられずに Watch が同じ ID で開始を頼み直しても、セッションは1つだけ始まる")
func startRetriedWithSameId() async throws {
    let clock = TestClock()
    let backend = phoneBackend(clock)
    let start = WatchMessage.start(id: eventId(), recordStore: store.store)
    let first = await replyTo(start, using: backend, recordStore: store)
    clock.advance(minutes: 1)
    let retried = await replyTo(start, using: backend, recordStore: store)
    #expect(sessionOf(first) != nil)
    #expect(sessionOf(first) == sessionOf(retried))
}

/// 開始して1分ごとに `kinds` の操作を1つずつ行ったあとの状態を、Watch から頼んだときと iPhone で行ったときとで返す
private func statesAfter(_ kinds: [SessionOperationKind]) async throws -> (throughWatch: TimerState?, onPhone: TimerState?) {
    let watchClock = TestClock()
    let throughWatch = phoneBackend(watchClock)
    var reply = await replyTo(.start(id: eventId(), recordStore: store.store), using: throughWatch, recordStore: store)
    let session = sessionOf(reply)
    let phoneClock = TestClock()
    let onPhone = phoneBackend(phoneClock)
    var phoneSnapshot = try await onPhone.startSession(id: eventId()).get()
    guard case .session(_, _, let phoneSession, _) = phoneSnapshot else { return (stateOf(reply), nil) }
    for kind in kinds {
        watchClock.advance(minutes: 1)
        phoneClock.advance(minutes: 1)
        reply = await replyTo(operate(kind, session), using: throughWatch, recordStore: store)
        phoneSnapshot = try await onPhone.operateSession(id: eventId(), kind: kind, session: phoneSession.id).get()
    }
    guard case .session(_, _, _, let phoneState) = phoneSnapshot else { return (stateOf(reply), nil) }
    return (stateOf(reply), phoneState)
}

@Test("Watch で一時停止すると、iPhone で一時停止したのと同じく集中の残り時間が止まる")
func pauseFromWatchMatchesPhone() async throws {
    let states = try await statesAfter([.pause])
    guard case .focus(let focus) = states.throughWatch, case .paused = focus.clock else {
        Issue.record("集中が一時停止していない: \(String(describing: states.throughWatch))")
        return
    }
    #expect(focus.remainingSeconds == 6 * 60)
    #expect(states.throughWatch == states.onPhone)
}

@Test("Watch で再開すると、iPhone で再開したのと同じく止めたところから集中が進む")
func resumeFromWatchMatchesPhone() async throws {
    let states = try await statesAfter([.pause, .resume])
    guard case .focus(let focus) = states.throughWatch, case .running = focus.clock else {
        Issue.record("集中が進んでいない: \(String(describing: states.throughWatch))")
        return
    }
    #expect(focus.remainingSeconds == 6 * 60)
    #expect(states.throughWatch == states.onPhone)
}

@Test("Watch で中断すると、iPhone で中断したのと同じく不成立セットになり待機に戻る")
func abortFromWatchMatchesPhone() async throws {
    let states = try await statesAfter([.abort])
    guard case .idle(let idle) = states.throughWatch else {
        Issue.record("待機になっていない: \(String(describing: states.throughWatch))")
        return
    }
    #expect(idle.setNumber == 1 && idle.completedSets == 0)
    #expect(states.throughWatch == states.onPhone)
}

@Test("Watch で終了すると、iPhone で終了したのと同じくセッションが閉じる")
func endFromWatchMatchesPhone() async throws {
    let states = try await statesAfter([.end])
    guard case .ended = states.throughWatch else {
        Issue.record("終了していない: \(String(describing: states.throughWatch))")
        return
    }
    #expect(states.throughWatch == states.onPhone)
}

@Test("届いたか確かめられずに Watch が同じ ID で同じ操作を頼み直しても、操作は1回だけ記録される")
func operationRetriedWithSameId() async throws {
    let clock = TestClock()
    let backend = phoneBackend(clock)
    let session = sessionOf(await replyTo(.start(id: eventId(), recordStore: store.store), using: backend, recordStore: store))
    clock.advance(minutes: 1)
    let pause = operate(.pause, session)
    let first = await replyTo(pause, using: backend, recordStore: store)
    clock.advance(minutes: 1)
    let retried = await replyTo(pause, using: backend, recordStore: store)
    guard case .session(_, _, let recorded, _) = snapshotOf(retried) else {
        Issue.record("頼み直したらセッションが返らない: \(retried)")
        return
    }
    #expect(recorded.events.operations.count == 1)
    #expect(stateOf(retried) == stateOf(first))
}

@Test("終了の答えが Watch に返らず、同じ ID で頼み直したら、終了したスナップショットが返り、記録は変わらない")
func endRetriedWithSameIdAfterSessionClosed() async throws {
    let clock = TestClock()
    let backend = phoneBackend(clock)
    let session = sessionOf(await replyTo(.start(id: eventId(), recordStore: store.store), using: backend, recordStore: store))
    clock.advance(minutes: 1)
    let end = operate(.end, session)
    let first = await replyTo(end, using: backend, recordStore: store)
    let before = try await backend.getCurrentSession().get()
    clock.advance(minutes: 1)
    let retried = await replyTo(end, using: backend, recordStore: store)
    guard case .ended = stateOf(retried) else {
        Issue.record("頼み直したら終了したスナップショットが返らない: \(retried)")
        return
    }
    #expect(stateOf(retried) == stateOf(first))
    #expect(try await backend.getCurrentSession().get().revision == before.revision)
}

@Test("Watch が同じ ID で別の操作を頼むと、断られた文言が返り、記録は変わらない")
func sameIdForAnotherOperationIsRefused() async throws {
    let clock = TestClock()
    let backend = phoneBackend(clock)
    let session = sessionOf(await replyTo(.start(id: eventId(), recordStore: store.store), using: backend, recordStore: store))
    let id = eventId()
    clock.advance(minutes: 1)
    _ = await replyTo(operate(.pause, session, id: id), using: backend, recordStore: store)
    let before = try await backend.getCurrentSession().get()
    clock.advance(minutes: 1)
    let reply = await replyTo(operate(.end, session, id: id), using: backend, recordStore: store)
    #expect(reply == .refused(message: "操作できませんでした。最新の状態を読み込み直しました。"))
    #expect(try await backend.getCurrentSession().get().revision == before.revision)
}

@Test(
    "いまできない操作（ジャーナル中の中断・一時停止中の一時停止・進んでいるときの再開・終了したあとの終了）を Watch が頼むと、断られた文言が返り、記録は変わらない",
    arguments: [
        ([], 7 * 60 + 30, SessionOperationKind.abort),
        ([.pause], 2 * 60, .pause),
        ([], 60, .resume),
        ([.end], 2 * 60, .end),
    ] as [([SessionOperationKind], Int64, SessionOperationKind)])
func unavailableOperationIsRefused(before kinds: [SessionOperationKind], at seconds: Int64, kind: SessionOperationKind)
    async throws
{
    let clock = TestClock()
    let backend = phoneBackend(clock)
    let session = sessionOf(await replyTo(.start(id: eventId(), recordStore: store.store), using: backend, recordStore: store))
    for done in kinds {
        clock.advance(minutes: 1)
        _ = await replyTo(operate(done, session), using: backend, recordStore: store)
    }
    clock.advance(seconds: seconds - Int64(kinds.count) * 60)
    let before = try await backend.getCurrentSession().get()
    let reply = await replyTo(operate(kind, session), using: backend, recordStore: store)
    #expect(reply == .refused(message: "操作できませんでした。最新の状態を読み込み直しました。"))
    #expect(try await backend.getCurrentSession().get().revision == before.revision)
}

@Test("Watch が古い表示のまま前のセッションを操作すると、iPhone のいまのセッションは変えず、表示が古いと断る")
func operationOnPreviousSessionIsRefused() async throws {
    let clock = TestClock()
    let backend = phoneBackend(clock)
    let previous = sessionOf(await replyTo(.start(id: eventId(), recordStore: store.store), using: backend, recordStore: store))
    clock.advance(minutes: 1)
    _ = try await backend.operateSession(id: eventId(), kind: .end, session: previous!).get()
    // Watch に届かないあいだに、iPhone で次のセッションを始めた
    _ = try await backend.startSession(id: eventId()).get()
    let before = try await backend.getCurrentSession().get()
    clock.advance(minutes: 1)
    for kind in [SessionOperationKind.pause, .end] {
        #expect(await replyTo(operate(kind, previous), using: backend, recordStore: store)
            == .refused(message: watchOutdatedMessage))
    }
    #expect(try await backend.getCurrentSession().get().revision == before.revision)
}

/// Watch の操作の頼みが記録先に届く直前に、ほかの端末がいまのセッションを終えて次のセッションを始める記録先。
/// iPhone が Watch の出しているセッションを確かめてから記録先に通すまでのあいだに、次のセッションが始まった場面（Issue #124）
private actor NextSessionStartsBeforeOperating: Backend {
    let base: DeviceBackend

    init(base: DeviceBackend) { self.base = base }

    func operateSession(id: SessionEventId, kind: SessionOperationKind, session: SessionId) async
        -> Result<SessionSnapshot, BackendError>
    {
        if case .success(.session(_, _, let current, _)) = await base.getCurrentSession() {
            _ = await base.operateSession(id: eventId(), kind: .end, session: current.id)
            _ = await base.startSession(id: eventId())
        }
        return await base.operateSession(id: id, kind: kind, session: session)
    }

    func getCurrentSession() async -> Result<SessionSnapshot, BackendError> { await base.getCurrentSession() }
    func startSession(id: SessionEventId) async -> Result<SessionSnapshot, BackendError> {
        await base.startSession(id: id)
    }
    func writeJournalEntry(id: JournalEntryId, body: String, tags: [TagName]) async
        -> Result<JournalEntry, BackendError>
    { await base.writeJournalEntry(id: id, body: body, tags: tags) }
    func writeRecordedJournalEntry(id: JournalEntryId, body: String, tags: [TagName], recording: Recording) async
        -> Result<JournalEntry, BackendError>
    { await base.writeRecordedJournalEntry(id: id, body: body, tags: tags, recording: recording) }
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

@Test("iPhone が Watch の出しているセッションを記録先に通すまでのあいだに、ほかの端末で次のセッションが始まっても、操作は次のセッションに当たらず、表示が古いと断る")
func operationMissesSessionStartedWhileForwarding() async throws {
    let clock = TestClock()
    let base = phoneBackend(clock)
    let backend = NextSessionStartsBeforeOperating(base: base)
    let shown = sessionOf(await replyTo(.start(id: eventId(), recordStore: store.store), using: backend, recordStore: store))
    clock.advance(minutes: 1)

    let reply = await replyTo(operate(.end, shown), using: backend, recordStore: store)

    #expect(reply == .refused(message: watchOutdatedMessage))
    guard case .session(_, _, let next, let state) = try await base.getCurrentSession().get() else {
        Issue.record("ほかの端末で始めた次のセッションが閉じた")
        return
    }
    #expect(next.id != shown)
    #expect(next.events.operations.isEmpty)
    #expect(state.kind == .focus)
}

@Test("終了の答えが Watch に返らないうちにほかの端末で次のセッションが始まり、Watch が同じ ID で頼み直すと、終えたセッションの様子は返さずに表示が古いと断る")
func resentEndAfterNextSessionStartedIsRefused() async throws {
    let clock = TestClock()
    let backend = phoneBackend(clock)
    let shown = sessionOf(await replyTo(.start(id: eventId(), recordStore: store.store), using: backend, recordStore: store))
    let end = operate(.end, shown)
    clock.advance(minutes: 1)
    _ = await replyTo(end, using: backend, recordStore: store)
    clock.advance(minutes: 1)
    let next = try await backend.startSession(id: eventId()).get()
    clock.advance(minutes: 1)

    #expect(await replyTo(end, using: backend, recordStore: store) == .refused(message: watchOutdatedMessage))
    let current = try await backend.getCurrentSession().get()
    #expect(current.revision == next.revision)
    guard case .session(_, _, let nextSession, _) = next, case .session(_, _, let currentSession, _) = current else {
        Issue.record("次のセッションが開いていない")
        return
    }
    #expect(currentSession == nextSession)
}

@Test("開始の答えが Watch に返らないうちにほかの端末でそのセッションを終えて次のセッションが始まり、Watch が同じ ID で頼み直すと、終えたセッションの様子を画面に渡さず、表示が古いと断る")
@MainActor
func resentStartAfterNextSessionStartedIsRefused() async throws {
    let clock = TestClock()
    let backend = phoneBackend(clock)
    let start = WatchMessage.start(id: eventId(), recordStore: store.store)
    let shown = sessionOf(await replyTo(start, using: backend, recordStore: store))
    clock.advance(minutes: 1)
    _ = try await backend.operateSession(id: eventId(), kind: .end, session: try #require(shown)).get()
    clock.advance(minutes: 1)
    let next = try await backend.startSession(id: eventId()).get()
    clock.advance(minutes: 1)
    var handed: [PhoneSnapshot] = []

    let answer = await answerWatch(start, recordStore: { (backend, store) }, answered: { handed.append($0) })

    #expect(answer == .refused(message: watchOutdatedMessage))
    #expect(handed.isEmpty)
    let current = try await backend.getCurrentSession().get()
    #expect(current.revision == next.revision)
    guard case .session(_, _, let nextSession, _) = next, case .session(_, _, let currentSession, _) = current else {
        Issue.record("次のセッションが開いていない")
        return
    }
    #expect(currentSession == nextSession)
}

@Test("Watch が前の記録先を出したまま開始・操作すると、iPhone のいまの記録先は変えず、表示が古いと断る")
func requestForPreviousRecordStoreIsRefused() async throws {
    let backend = phoneBackend(TestClock())
    let session = sessionOf(await replyTo(.start(id: eventId(), recordStore: store.store), using: backend, recordStore: store))
    let before = try await backend.getCurrentSession().get()
    let previousStore = tag("signed-out", opened: 0)
    let requests: [WatchMessage] = [
        .start(id: eventId(), recordStore: previousStore.store),
        .operate(id: eventId(), kind: .end, session: session!, recordStore: previousStore.store),
    ]
    for request in requests {
        #expect(await replyTo(request, using: backend, recordStore: store) == .refused(message: watchOutdatedMessage))
    }
    #expect(try await backend.getCurrentSession().get() == before)
}

@Test("Watch で終了すると、iPhone は Watch に答える前に終了したスナップショットを画面に渡し、その先の通知を予約しない")
@MainActor
func answeredSnapshotReachesPhoneBeforeReply() async throws {
    let clock = TestClock()
    let backend = phoneBackend(clock)
    var handed: [PhoneSnapshot] = []
    let started = await answerWatch(
        .start(id: eventId(), recordStore: store.store), recordStore: { (backend, store) }, answered: { handed.append($0) })
    clock.advance(minutes: 1)
    let ended = await answerWatch(
        operate(.end, sessionOf(started)), recordStore: { (backend, store) }, answered: { handed.append($0) })

    // 答えが返った時点で、画面にはもう渡し終えている
    guard case .snapshot(let startedAnswer) = started, case .snapshot(let endedAnswer) = ended else {
        Issue.record("スナップショットが返らない: \(started) / \(ended)")
        return
    }
    #expect(handed == [startedAnswer, endedAnswer])
    // 画面が開始したときのスナップショットのままだと、Watch が振動の範囲を閉じたときに、終えたセッションの通知を予約し直してしまう
    let now = clock.read()
    #expect(!phaseNotificationPlanOf(startedAnswer.received.snapshot, now: now, settings: .defaults, watch: .off).isEmpty)
    #expect(phaseNotificationPlanOf(endedAnswer.received.snapshot, now: now, settings: .defaults, watch: .off).isEmpty)
}

@Test("Watch の頼みに答えるあいだに iPhone が記録先を替えたら、替わった先の今の様子を画面に渡して答える")
@MainActor
func recordStoreSwitchedWhileAnswering() async throws {
    let device = phoneBackend(TestClock())
    let account = phoneBackend(TestClock())
    let accountStore = tag("account", opened: 2)
    _ = try await account.startSession(id: eventId()).get()
    var reads = 0
    var handed: [PhoneSnapshot] = []
    let answer = await answerWatch(
        .start(id: eventId(), recordStore: store.store),
        recordStore: {
            reads += 1
            return reads == 1 ? (device, store) : (account, accountStore)
        }, answered: { handed.append($0) })
    guard case .snapshot(let snapshot) = answer else {
        Issue.record("スナップショットが返らない: \(answer)")
        return
    }
    #expect(snapshot.recordStore == accountStore)
    #expect(snapshot.received.snapshot == (try await account.getCurrentSession().get()))
    #expect(handed == [snapshot])
}

/// 頼みの操作イベントの ID
private func eventIdOf(_ request: WatchRequest?) -> SessionEventId? {
    switch request?.message {
    case .start(let id, _)?, .operate(let id, _, _, _)?: id
    case .current?, .vibration?, nil: nil
    }
}

private func phoneSnapshotOf(_ reply: PhoneMessage) throws -> PhoneSnapshot {
    guard case .snapshot(let snapshot) = reply else { throw WatchLinkTestError.noSnapshot(reply) }
    return snapshot
}

private enum WatchLinkTestError: Error {
    case noSnapshot(PhoneMessage)
}

@Test("答えが返らなかった頼みを、同じ記録を見たまま押し直すと、同じ操作イベントの ID で送り直す。ほかの操作は新しい ID で送る")
func unansweredRequestIsResentWithSameId() async throws {
    let clock = TestClock()
    let backend = phoneBackend(clock)
    let shown = try phoneSnapshotOf(
        await replyTo(.start(id: eventId(), recordStore: store.store), using: backend, recordStore: store))
    let pause = try #require(WatchRequest.of(.operate(.pause), shown: shown, unanswered: nil, newEventId: eventId))
    // 記録されていなかったので、今の様子を頼み直すと、同じ変更の番号のスナップショットが届く（記録先の時刻は進んでいる）
    clock.advance(minutes: 1)
    let refreshed = try phoneSnapshotOf(await replyTo(.current, using: backend, recordStore: store))
    #expect(refreshed != shown)
    #expect(WatchRequest.of(.operate(.pause), shown: refreshed, unanswered: pause, newEventId: eventId) == pause)
    let end = WatchRequest.of(.operate(.end), shown: refreshed, unanswered: pause, newEventId: eventId)
    #expect(eventIdOf(end) != nil && eventIdOf(end) != eventIdOf(pause))
}

@Test("答えが返らなかった頼みを、iPhone が同じ記録先を開き直した（起き直した）あとも同じ記録を見たまま押し直すと、同じ操作イベントの ID で送り直す")
func unansweredRequestIsResentAfterSameStoreReopened() async throws {
    let backend = phoneBackend(TestClock())
    let shown = try phoneSnapshotOf(
        await replyTo(.start(id: eventId(), recordStore: store.store), using: backend, recordStore: store))
    let pause = try #require(WatchRequest.of(.operate(.pause), shown: shown, unanswered: nil, newEventId: eventId))
    let refreshed = try phoneSnapshotOf(
        await replyTo(.current, using: backend, recordStore: tag("device", opened: 1, launch: "after")))
    #expect(refreshed.recordStore != shown.recordStore)
    #expect(WatchRequest.of(.operate(.pause), shown: refreshed, unanswered: pause, newEventId: eventId) == pause)
}

@Test("Watch の頼みに答えるあいだに iPhone がログインしてログアウトし、同じ記録先に戻ったら、開き直した記録先の今の様子を画面に渡して答える")
@MainActor
func recordStoreReopenedWhileAnswering() async throws {
    let device = phoneBackend(TestClock())
    // この端末の記録先（1番目）で答えるあいだに、アカウント（2番目）を開いて閉じ、この端末の記録先を開き直した（3番目）
    let reopened = tag("device", opened: 3)
    var reads = 0
    var handed: [PhoneSnapshot] = []
    let answer = await answerWatch(
        .start(id: eventId(), recordStore: store.store),
        recordStore: {
            reads += 1
            return reads == 1 ? (device, store) : (device, reopened)
        }, answered: { handed.append($0) })
    let snapshot = try phoneSnapshotOf(answer)
    #expect(snapshot.recordStore == reopened)
    #expect(snapshot.received.snapshot == (try await device.getCurrentSession().get()))
    #expect(handed == [snapshot])
}

@Test("答えが返らなかった頼みが実は記録されていて、頼み直した今の様子で記録が進んでいたら、次の頼みは新しい ID で送る")
func requestAfterRecordedUnansweredUsesNewId() async throws {
    let clock = TestClock()
    let backend = phoneBackend(clock)
    let shown = try phoneSnapshotOf(
        await replyTo(.start(id: eventId(), recordStore: store.store), using: backend, recordStore: store))
    let pause = try #require(WatchRequest.of(.operate(.pause), shown: shown, unanswered: nil, newEventId: eventId))
    clock.advance(minutes: 1)
    // iPhone には届いて記録されたが、答えが Watch に返らなかった
    _ = await replyTo(pause.message, using: backend, recordStore: store)
    let refreshed = try phoneSnapshotOf(await replyTo(.current, using: backend, recordStore: store))
    let again = WatchRequest.of(.operate(.pause), shown: refreshed, unanswered: pause, newEventId: eventId)
    #expect(eventIdOf(again) != nil && eventIdOf(again) != eventIdOf(pause))
}

@Test("Watch の頼みには画面に出している記録先とセッションを添え、セッションがないのに操作を頼むことはない")
func requestCarriesShownSessionAndRecordStore() async throws {
    let backend = phoneBackend(TestClock())
    let empty = try phoneSnapshotOf(await replyTo(.current, using: backend, recordStore: store))
    #expect(WatchRequest.of(.operate(.end), shown: empty, unanswered: nil, newEventId: eventId) == nil)
    let start = WatchRequest.of(.start, shown: empty, unanswered: nil, newEventId: eventId)
    guard case .start(_, let startStore)? = start?.message else {
        Issue.record("開始の頼みにならない: \(String(describing: start))")
        return
    }
    #expect(startStore == store.store)
    let shown = try phoneSnapshotOf(await replyTo(start!.message, using: backend, recordStore: store))
    let end = WatchRequest.of(.operate(.end), shown: shown, unanswered: nil, newEventId: eventId)
    guard case .operate(_, .end, let session, let endStore)? = end?.message else {
        Issue.record("終了の頼みにならない: \(String(describing: end))")
        return
    }
    #expect(session == sessionOf(.snapshot(shown)) && endStore == store.store)
}

@Test("答えたスナップショットを画面に渡すあいだに iPhone が記録先を替えたら、替わった先の今の様子を渡し直して答える。開始はやり直さない")
@MainActor
func recordStoreSwitchedWhileHandingOver() async throws {
    let device = phoneBackend(TestClock())
    let account = phoneBackend(TestClock())
    let accountStore = tag("account", opened: 2)
    var switched = false
    var handed: [PhoneSnapshot] = []
    let answer = await answerWatch(
        .start(id: eventId(), recordStore: store.store), recordStore: { switched ? (account, accountStore) : (device, store) },
        answered: {
            handed.append($0)
            switched = true
        })
    guard case .snapshot(let snapshot) = answer else {
        Issue.record("スナップショットが返らない: \(answer)")
        return
    }
    #expect(snapshot.recordStore == accountStore)
    #expect(snapshot.received.snapshot == (try await account.getCurrentSession().get()))
    guard case .noSession = snapshot.received.snapshot else {
        Issue.record("替わった先の記録先でも開始した: \(snapshot)")
        return
    }
    #expect(handed.map(\.recordStore) == [store, accountStore])
    #expect(handed.last == snapshot)
}

@Test("Watch の頼みが断られたら、答えるあいだに iPhone の記録先が替わっても（ログインが切れたなど）、替わった先の様子ではなく断りを返す")
@MainActor
func refusalSurvivesRecordStoreSwitch() async throws {
    let account = phoneBackend(TestClock())
    let device = phoneBackend(TestClock())
    let accountStore = tag("account", opened: 2)
    let session = sessionOf(
        await replyTo(.start(id: eventId(), recordStore: accountStore.store), using: account, recordStore: accountStore))
    var reads = 0
    var handed: [PhoneSnapshot] = []
    // 進んでいる集中に再開を頼んで断られ、そのころにこの端末の記録先に替わる
    let answer = await answerWatch(
        .operate(id: eventId(), kind: .resume, session: session!, recordStore: accountStore.store),
        recordStore: {
            reads += 1
            return reads == 1 ? (account, accountStore) : (device, store)
        }, answered: { handed.append($0) })
    #expect(answer == .refused(message: "操作できませんでした。最新の状態を読み込み直しました。"))
    #expect(handed.isEmpty)
}

@Test("iPhone は Watch に答える前に、画面に渡すのが終わるまで待つ")
@MainActor
func answerWaitsForHandOver() async throws {
    let backend = phoneBackend(TestClock())
    var finished = false
    _ = await answerWatch(
        .start(id: eventId(), recordStore: store.store), recordStore: { (backend, store) },
        answered: { _ in
            try? await Task.sleep(for: .milliseconds(50))
            finished = true
        })
    #expect(finished)
}

@Test("同じ記録先を開き直すときは前と同じ ID にし、ログインするたびにアカウントの ID を新しくする。この端末の記録先の ID は替えない")
func recordStoreIdsSurviveRelaunch() throws {
    var count = 0
    func newId() -> RecordStoreId {
        count += 1
        return RecordStoreId("id-\(count)")
    }
    var ids = RecordStoreIds(newId: newId)
    let device = ids.id(opening: .device, newId: newId)
    let signedIn = ids.id(opening: .signedInAccount, newId: newId)
    #expect(signedIn != device)
    // iPhone のアプリが裏で終了させられ、残しておいた ID から起き直した
    var relaunched = try #require(
        WatchLinkCoding.decode(RecordStoreIds.self, from: WatchLinkCoding.encode(ids)))
    #expect(relaunched.id(opening: .device, newId: newId) == device)
    #expect(relaunched.id(opening: .restoredAccount, newId: newId) == signedIn)
    // ログアウトしてログインし直すと、別のアカウントかもしれないので新しい ID
    #expect(relaunched.id(opening: .device, newId: newId) == device)
    let signedInAgain = relaunched.id(opening: .signedInAccount, newId: newId)
    #expect(signedInAgain != signedIn && signedInAgain != device)
    // アカウントの ID が残っていなければ、起き直したときに新しく作る
    var fresh = RecordStoreIds(newId: newId)
    #expect(fresh.id(opening: .restoredAccount, newId: newId) != fresh.id(opening: .device, newId: newId))
}

@Test("前の版で残した記録先の ID も読める")
func recordStoreIdsSavedByPreviousVersionAreReadable() throws {
    let saved = Data(#"{"device":{"rawValue":"device-id"},"account":{"rawValue":"account-id"}}"#.utf8)
    var ids = try #require(WatchLinkCoding.decode(RecordStoreIds.self, from: saved))
    #expect(ids.id(opening: .device, newId: { RecordStoreId("new") }) == RecordStoreId("device-id"))
    #expect(ids.id(opening: .restoredAccount, newId: { RecordStoreId("new") }) == RecordStoreId("account-id"))
}

@Test("裏で終了させられた iPhone が Watch の頼みで起き直しても、Watch が前に受け取った印で頼んだ開始と操作を断らない")
func requestFromBeforeRelaunchIsAccepted() async throws {
    let before = tag("device", opened: 1, launch: "before")
    // 同じ記録先を、次の起動の中で開いた（開いた順は数え直しになる）
    let after = tag("device", opened: 1, launch: "after")
    let backend = phoneBackend(TestClock())
    let session = try #require(
        sessionOf(await replyTo(.start(id: eventId(), recordStore: before.store), using: backend, recordStore: after)))
    let reply = await replyTo(
        .operate(id: eventId(), kind: .pause, session: session, recordStore: before.store), using: backend,
        recordStore: after)
    guard case .focus(let focus) = stateOf(reply), case .paused = focus.clock else {
        Issue.record("起き直した iPhone が操作を断った: \(reply)")
        return
    }
}

/// 録音を文字にした本文が、いまの記録先のどの記入になっているか
private func entriesOf(_ backend: DeviceBackend) async throws -> [JournalEntry] {
    try await backend.getTimeline(before: nil).get().sessions.flatMap(\.entries)
}

private func recordingId() -> JournalEntryId { JournalEntryId(UUID().uuidString.lowercased())! }

@Test("Watch の録音は、録音したときの記録先がいまの記録先と同じなら、録音したときのセッションの記入として録音した時刻で書く")
func recordingWritten() async throws {
    let clock = TestClock()
    let backend = phoneBackend(clock)
    let session = sessionOf(await replyTo(.start(id: eventId(), recordStore: store.store), using: backend, recordStore: store))
    let recordedAt = clock.read().adding(milliseconds: 3 * 60_000)
    clock.advance(minutes: 9)
    let recording = WatchRecording(id: recordingId(), recordedAt: recordedAt, session: session!, recordStore: store.store)

    let written = await writeWatchRecording(recording, body: "録音した", tags: [], using: backend, recordStore: store.store)

    let entry = try written.get()
    #expect(entry.id == recording.id)
    #expect(entry.sessionId == session)
    #expect(entry.writtenAt == recordedAt)
    #expect(try await entriesOf(backend) == [entry])
}

@Test("録音したときの記録先がいまの記録先と違えば（ログイン・ログアウトした）、書かずに記録先が替わったと断る")
func recordingForAnotherRecordStore() async throws {
    let clock = TestClock()
    let backend = phoneBackend(clock)
    let session = sessionOf(await replyTo(.start(id: eventId(), recordStore: store.store), using: backend, recordStore: store))
    let recording = WatchRecording(
        id: recordingId(), recordedAt: clock.read(), session: session!, recordStore: RecordStoreId("account"))
    clock.advance(minutes: 1)

    let written = await writeWatchRecording(recording, body: "録音した", tags: [], using: backend, recordStore: store.store)

    #expect(written == .failure(.recordStoreChanged))
    #expect(try await entriesOf(backend).isEmpty)
}

@Test("録音した時刻にセッションが終わっていたら、書かずに記録先の断った理由を返す")
func recordingAfterSessionEnded() async throws {
    let clock = TestClock()
    let backend = phoneBackend(clock)
    let session = sessionOf(await replyTo(.start(id: eventId(), recordStore: store.store), using: backend, recordStore: store))
    clock.advance(minutes: 10)
    _ = await replyTo(operate(.end, session), using: backend, recordStore: store)
    clock.advance(minutes: 1)
    let recording = WatchRecording(id: recordingId(), recordedAt: clock.read(), session: session!, recordStore: store.store)

    let written = await writeWatchRecording(recording, body: "録音した", tags: [], using: backend, recordStore: store.store)

    #expect(written == .failure(.backend(.rejected(.recordedAfterSessionEnded))))
    #expect(try await entriesOf(backend).isEmpty)
}

@Test("同じ録音を2回書いても、記入は1件")
func recordingWrittenTwice() async throws {
    let clock = TestClock()
    let backend = phoneBackend(clock)
    let session = sessionOf(await replyTo(.start(id: eventId(), recordStore: store.store), using: backend, recordStore: store))
    let recording = WatchRecording(id: recordingId(), recordedAt: clock.read(), session: session!, recordStore: store.store)
    clock.advance(minutes: 1)

    let first = await writeWatchRecording(recording, body: "録音した", tags: [], using: backend, recordStore: store.store)
    clock.advance(minutes: 1)
    let second = await writeWatchRecording(recording, body: "録音した", tags: [], using: backend, recordStore: store.store)

    #expect(second == first)
    #expect(try await entriesOf(backend).count == 1)
}

@Test("Watch の録音は、送る形にして戻しても同じ")
func recordingCoding() {
    let recording = WatchRecording(
        id: recordingId(), recordedAt: t0, session: SessionId(UUID().uuidString.lowercased())!,
        recordStore: store.store)

    #expect(WatchLinkCoding.decode(WatchRecording.self, from: WatchLinkCoding.encode(recording)) == recording)
}

@Test("Watch が今の様子を頼むと、iPhone の記録先の今のスナップショットが返る")
func currentSnapshot() async throws {
    let backend = phoneBackend(TestClock())
    _ = try await backend.startSession(id: eventId()).get()
    let reply = await replyTo(.current, using: backend, recordStore: store)
    #expect(snapshotOf(reply) == (try await backend.getCurrentSession().get()))
}

@Test("Watch が振動で知らせる範囲を伝えると、記録先に通さずに受け取ったと答える")
func vibrationIsAcceptedWithoutTouchingRecords() async throws {
    let backend = phoneBackend(TestClock())
    let before = try await backend.getCurrentSession().get()
    let covering = ToldWatchVibration(vibration: .covering(before: t0), sequence: 1)
    #expect(await replyTo(.vibration(covering), using: backend, recordStore: store) == .accepted)
    #expect(await replyTo(.vibration(.none), using: backend, recordStore: store) == .accepted)
    #expect(try await backend.getCurrentSession().get() == before)
}

@Test("iPhone は Watch が伝えた番号で範囲の新旧を決め、先に伝えた範囲が閉じたあとに届いたら捨てる")
func laterToldVibrationWins() {
    let covering = ToldWatchVibration(vibration: .covering(before: t0.adding(milliseconds: 900_000)), sequence: 10)
    let closed = ToldWatchVibration(vibration: .off, sequence: 11)
    #expect(ToldWatchVibration.none.applying(covering) == covering)
    #expect(covering.applying(closed) == closed)
    // 範囲を伸ばす頼みが、閉じる頼みより遅れて届いた
    #expect(closed.applying(covering) == nil)
    // 届いたか確かめられずに送り直した同じ頼み
    #expect(closed.applying(closed) == closed)
}

@Test("Watch が伝える番号は、前の番号より大きく、時計が戻っても前より小さくならない")
func sequenceOnlyGrows() {
    #expect(nextWatchVibrationSequence(after: 0, deviceNow: t0) == t0.milliseconds)
    #expect(nextWatchVibrationSequence(after: t0.milliseconds, deviceNow: t0) == t0.milliseconds + 1)
    // 時計が1秒戻った
    #expect(
        nextWatchVibrationSequence(after: t0.milliseconds + 5, deviceNow: t0.adding(milliseconds: -1000))
            == t0.milliseconds + 6)
}

@Test("頼みと答えは送る形にして戻しても同じ")
func codingRoundTrip() async throws {
    let backend = phoneBackend(TestClock())
    let reply = await replyTo(.start(id: eventId(), recordStore: store.store), using: backend, recordStore: store)
    let session = try #require(sessionOf(reply))
    let messages: [WatchMessage] =
        [
            .current, .start(id: eventId(), recordStore: store.store), .vibration(.none),
            .vibration(ToldWatchVibration(vibration: .covering(before: t0), sequence: 1)),
        ]
        + SessionOperationKind.allCases.map { .operate(id: eventId(), kind: $0, session: session, recordStore: store.store) }
    for message in messages {
        #expect(WatchLinkCoding.decode(WatchMessage.self, from: WatchLinkCoding.encode(message)) == message)
    }
    let replies: [PhoneMessage] = [reply, .refused(message: "操作できませんでした。"), .accepted]
    for reply in replies {
        #expect(WatchLinkCoding.decode(PhoneMessage.self, from: WatchLinkCoding.encode(reply)) == reply)
    }
    #expect(WatchLinkCoding.decode(WatchMessage.self, from: Data("{}".utf8)) == nil)
}

private func phoneSnapshot(revision: Int, serverTime: Instant = t0, store: RecordStoreTag) -> PhoneSnapshot {
    PhoneSnapshot(
        received: Received(
            snapshot: .noSession(serverTime: serverTime, revision: Revision(revision)!),
            offset: ClockOffset(serverAheadMs: 0)),
        recordStore: store)
}

@Test("同じ記録先のスナップショットは、手元より古いものが後から届いても捨てる")
func olderSnapshotFromSameStoreIsDropped() {
    let newer = phoneSnapshot(revision: 5, store: store)
    let loading = PhoneSnapshotLoading.waiting.applying(newer).applying(phoneSnapshot(revision: 4, store: store))
    #expect(loading == .loaded(newer))
}

@Test("iPhone がログイン・ログアウトで記録先を替えたら、変更の番号が小さくても新しい記録先のスナップショットに置き換える")
func snapshotFromAnotherStoreReplaces() {
    let account = phoneSnapshot(revision: 2, store: tag("account", opened: 2))
    let loading = PhoneSnapshotLoading.waiting.applying(phoneSnapshot(revision: 40, store: store)).applying(account)
    #expect(loading == .loaded(account))
    // ログアウトして、この端末の記録先を開き直した
    let reopened = phoneSnapshot(revision: 40, store: tag("device", opened: 3))
    #expect(loading.applying(reopened) == .loaded(reopened))
}

@Test("Watch の頼みの答えが iPhone を出たあとに iPhone が記録先を替え、替わった先の知らせが先に届いたら、あとから届いた前の記録先の答えは捨てる")
func answerFromPreviousStoreAfterNoticeIsDropped() {
    let shown = phoneSnapshot(revision: 4, store: store)
    let notice = phoneSnapshot(revision: 2, store: tag("account", opened: 2))
    let answer = phoneSnapshot(revision: 5, store: store)
    let loading = PhoneSnapshotLoading.waiting.applying(shown).applying(notice).applying(answer)
    #expect(loading == .loaded(notice))
}

@Test("記録先を開き直したあとに、前に開いていたときの同じ記録先のスナップショットが届いたら、変更の番号で新旧を決める")
func snapshotFromSameStoreOpenedEarlierComparesRevision() {
    let reopened = tag("device", opened: 3)
    let loading = PhoneSnapshotLoading.waiting.applying(phoneSnapshot(revision: 5, store: reopened))
    #expect(loading.applying(phoneSnapshot(revision: 4, store: store)) == loading)
    #expect(
        loading.applying(phoneSnapshot(revision: 6, store: store)) == .loaded(phoneSnapshot(revision: 6, store: reopened)))
}

@Test("前に開いていたときの同じ記録先のスナップショットが遅れて届いても、手元の開いた順は戻らず、そのあと遅れて届いた前の記録先のものは捨てる")
func lateSnapshotFromSameStoreKeepsLaterOpening() {
    // この端末の記録先（1番目）→ アカウント（2番目）→ ログアウトしてこの端末の記録先（3番目）
    let reopened = tag("device", opened: 3)
    let loading = PhoneSnapshotLoading.waiting.applying(phoneSnapshot(revision: 40, store: reopened))
        .applying(phoneSnapshot(revision: 40, store: store))
    #expect(loading == .loaded(phoneSnapshot(revision: 40, store: reopened)))
    #expect(loading.applying(phoneSnapshot(revision: 2, store: tag("account", opened: 2))) == loading)
}

@Test("iPhone の時計が戻り、同じ記録先を後に開いたときのスナップショットの時刻が前になっても、開いた順は進み、そのあと遅れて届いた前の記録先のものは捨てる")
func laterOpeningWithEarlierServerTimeAdvancesOpening() {
    let reopened = tag("device", opened: 3)
    let loading = PhoneSnapshotLoading.waiting.applying(phoneSnapshot(revision: 40, store: store))
        .applying(phoneSnapshot(revision: 40, serverTime: t0.adding(milliseconds: -1000), store: reopened))
    #expect(loading == .loaded(phoneSnapshot(revision: 40, store: reopened)))
    #expect(loading.applying(phoneSnapshot(revision: 2, store: tag("account", opened: 2))) == loading)
}

@Test("iPhone のアプリが起動し直して同じ記録先を開いたら、その印に替わり、前の起動で開いた順は引き継がない")
func sameStoreFromAnotherLaunchTakesNewTag() {
    let afterRelaunch = phoneSnapshot(
        revision: 40, serverTime: t0.adding(milliseconds: 1000), store: tag("device", opened: 1, launch: "after"))
    let loading = PhoneSnapshotLoading.waiting
        .applying(phoneSnapshot(revision: 40, store: tag("device", opened: 3, launch: "before")))
        .applying(afterRelaunch)
    #expect(loading == .loaded(afterRelaunch))
    // 新しい起動の中で次に開いた記録先のスナップショットは、置き換える
    let account = phoneSnapshot(revision: 2, store: tag("account", opened: 2, launch: "after"))
    #expect(loading.applying(account) == .loaded(account))
}

@Test("iPhone のアプリが起動し直したあとのスナップショットは、前の起動で開いた順に関わらず、違う記録先なら置き換える")
func snapshotFromAnotherLaunchReplaces() {
    let beforeRelaunch = phoneSnapshot(revision: 40, store: tag("account", opened: 5, launch: "before"))
    let afterRelaunch = phoneSnapshot(revision: 2, store: tag("device", opened: 1, launch: "after"))
    let loading = PhoneSnapshotLoading.waiting.applying(beforeRelaunch).applying(afterRelaunch)
    #expect(loading == .loaded(afterRelaunch))
}
