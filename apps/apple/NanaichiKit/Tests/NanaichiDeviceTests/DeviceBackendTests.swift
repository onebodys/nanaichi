import Foundation
import GRDB
import Testing

@testable import NanaichiDevice
@testable import NanaichiDomain

// Web の `apps/web/src/device/device-backend.test.ts` のうち、SQLite の記録先に当てはまる場面。
// タブの間のロックと BroadcastChannel、persist() はブラウザに固有なので移さない（ADR 0028）

private func isSession(_ result: Result<SessionSnapshot, BackendError>) -> Bool {
    guard case .success(.session) = result else { return false }
    return true
}

private func tagsOfEntries(_ backend: DeviceBackend) async throws -> [[TagName]] {
    try await backend.getTimeline(before: nil).get().sessions.flatMap { $0.entries.map(\.tags) }
}

@Suite("この端末の記録先")
struct DeviceBackendTests {
    @Test("開始すると記録され、記録先を開き直しても残っている")
    func persists() async throws {
        let database = TemporaryDatabase()
        #expect(try await database.backend().getCurrentSession().get() == .noSession(serverTime: T0, revision: .initial))

        _ = try await database.backend().startSession(id: eventId()).get()

        let reopened = database.backend()
        #expect(isSession(await reopened.getCurrentSession()))
        let id = entryId()
        _ = try await reopened.writeJournalEntry(id: id, body: "読書をした", tags: []).get()
        let page = try await database.backend().getTimeline(before: nil).get()
        #expect(page.sessions.flatMap { $0.entries.map(\.id) } == [id])
    }

    @Test("2つの画面から同時に開始してもセッションは1つ")
    func concurrentStart() async throws {
        let backend = DeviceBackend(location: .inMemory, clock: { T0 })
        async let first = backend.startSession(id: eventId())
        async let second = backend.startSession(id: eventId())
        let results = await [first, second]

        #expect(results.filter(isSession).count == 1)
        #expect(results.contains { $0 == .failure(.rejected(.sessionAlreadyInProgress)) })
    }

    @Test("受け取り始めるとまず繋がったと知らせ、書いたあとは受け取っているすべての画面に同期メッセージが届く")
    func syncMessages() async throws {
        let backend = DeviceBackend(location: .inMemory, clock: { T0 })
        var menuBar = await backend.subscribe().makeAsyncIterator()
        var window = await backend.subscribe().makeAsyncIterator()

        let snapshot = try await backend.startSession(id: eventId()).get()

        #expect(await menuBar.next() == .connected)
        #expect(await menuBar.next() == .message(.sessionChanged(snapshot)))
        #expect(await window.next() == .connected)
        #expect(await window.next() == .message(.sessionChanged(snapshot)))
    }

    @Test("受け取るのをやめると、そのあとの同期メッセージは届かない")
    func stopReceiving() async throws {
        let backend = DeviceBackend(location: .inMemory, clock: { T0 })
        let stream = await backend.subscribe()
        let receiving = Task {
            var received: [SyncEvent] = []
            for await event in stream { received.append(event) }
            return received
        }
        receiving.cancel()
        #expect(await receiving.value.allSatisfy { $0 == .connected })

        _ = try await backend.startSession(id: eventId()).get()
        var after = stream.makeAsyncIterator()
        #expect(await after.next() == nil)
    }

    @Test("前のセッションを出したまま操作すると、次のセッションが開いていれば断り、次のセッションを変えず、何も知らせない")
    func operationForAnotherSession() async throws {
        let clock = TestClock()
        let backend = DeviceBackend(location: .inMemory, clock: { clock.now })
        let (shown, _) = try inSession(try await backend.startSession(id: eventId()).get())
        clock.advance(minute)
        _ = try await backend.operateSession(id: eventId(), kind: .end, session: shown.id).get()
        let next = try await backend.startSession(id: eventId()).get()
        let (nextSession, _) = try inSession(next)
        var events = await backend.subscribe().makeAsyncIterator()
        #expect(await events.next() == .connected)
        clock.advance(minute)

        #expect(
            await backend.operateSession(id: eventId(), kind: .end, session: shown.id)
                == .failure(.rejected(.anotherSessionInProgress)))

        let current = try await backend.getCurrentSession().get()
        #expect(current.revision == next.revision)
        #expect(try inSession(current).session == nextSession)
        let paused = try await backend.operateSession(id: eventId(), kind: .pause, session: nextSession.id).get()
        #expect(await events.next() == .message(.sessionChanged(paused)))
    }

    @Test("Watch の録音から来た記入は、録音した時刻と録音したときのセッションで書き、同じ録音を送り直しても1件で、記入の保存とセッションの変化を知らせる")
    func recordedEntry() async throws {
        let clock = TestClock()
        let backend = DeviceBackend(location: .inMemory, clock: { clock.now })
        let (session, _) = try inSession(try await backend.startSession(id: eventId()).get())
        clock.advance(9 * minute)
        var events = await backend.subscribe().makeAsyncIterator()
        #expect(await events.next() == .connected)
        let id = entryId()
        let recording = Recording(recordedAt: at(3), session: session.id)

        let entry = try await backend.writeRecordedJournalEntry(id: id, body: "録音した", tags: [], recording: recording)
            .get()
        clock.advance(minute)
        let resent = try await backend.writeRecordedJournalEntry(
            id: id, body: "録音した", tags: [], recording: recording
        ).get()

        #expect(entry.sessionId == session.id)
        #expect(entry.writtenAt == at(3))
        #expect(entry.writtenDuring == .focus(round: 1, setNumber: 1))
        #expect(resent == entry)
        #expect(try await backend.getTimeline(before: nil).get().sessions.flatMap(\.entries) == [entry])
        #expect(await events.next() == .message(.journalEntrySaved(entry)))
        guard case .message(.sessionChanged(let snapshot)) = await events.next() else {
            Issue.record("セッションの変化が届かない")
            return
        }
        #expect(try inSession(snapshot).session.journalEntryTimes == [at(3)])
    }

    @Test("録音した時刻が終了より後なら recordedAfterSessionEnded、録音したときのセッションがなければ sessionNotFound で断り、記録しない")
    func recordedEntryRejected() async throws {
        let clock = TestClock()
        let backend = DeviceBackend(location: .inMemory, clock: { clock.now })
        let (session, _) = try inSession(try await backend.startSession(id: eventId()).get())
        clock.advance(10 * minute)
        _ = try await backend.operateSession(id: eventId(), kind: .end, session: session.id).get()
        clock.advance(2 * minute)

        let late = await backend.writeRecordedJournalEntry(
            id: entryId(), body: "録音した", tags: [], recording: Recording(recordedAt: at(11), session: session.id))
        let unknown = await backend.writeRecordedJournalEntry(
            id: entryId(), body: "録音した", tags: [], recording: Recording(recordedAt: at(9), session: sessionId()))

        #expect(late == .failure(.rejected(.recordedAfterSessionEnded)))
        #expect(unknown == .failure(.rejected(.sessionNotFound)))
        #expect(try await backend.getTimeline(before: nil).get().sessions.flatMap(\.entries).isEmpty)
    }

    @Test("終えたセッションに録音を書くと、記入だけが届き、セッションの変化は届かない。終えて次のセッションを始めたあとに同じ録音を送り直しても1件")
    func recordedEntryInEndedSession() async throws {
        let clock = TestClock()
        let backend = DeviceBackend(location: .inMemory, clock: { clock.now })
        let (session, _) = try inSession(try await backend.startSession(id: eventId()).get())
        let id = entryId()
        let recording = Recording(recordedAt: at(3), session: session.id)
        clock.advance(10 * minute)
        _ = try await backend.operateSession(id: eventId(), kind: .end, session: session.id).get()
        var events = await backend.subscribe().makeAsyncIterator()
        #expect(await events.next() == .connected)
        clock.advance(minute)

        let entry = try await backend.writeRecordedJournalEntry(id: id, body: "録音した", tags: [], recording: recording)
            .get()
        _ = try await backend.startSession(id: eventId()).get()
        clock.advance(minute)
        let resent = try await backend.writeRecordedJournalEntry(
            id: id, body: "録音した", tags: [], recording: recording
        ).get()

        #expect(resent == entry)
        #expect(await events.next() == .message(.journalEntrySaved(entry)))
        // 次に届くのは開始の知らせで、記入のあとのセッションの変化はない
        guard case .message(.sessionChanged(let started)) = await events.next() else {
            Issue.record("開始の知らせが届かない")
            return
        }
        #expect(try inSession(started).session.id != session.id)
        let sessions = try await backend.getTimeline(before: nil).get().sessions
        #expect(sessions.flatMap(\.entries) == [entry])
    }

    @Test("録音から書いた記入を削除したあとに同じ録音を送り直すと、journalEntryNotFound で断る")
    func recordedEntryResentAfterDelete() async throws {
        let clock = TestClock()
        let backend = DeviceBackend(location: .inMemory, clock: { clock.now })
        let (session, _) = try inSession(try await backend.startSession(id: eventId()).get())
        clock.advance(5 * minute)
        let id = entryId()
        let recording = Recording(recordedAt: at(3), session: session.id)
        _ = try await backend.writeRecordedJournalEntry(id: id, body: "録音した", tags: [], recording: recording).get()
        _ = try await backend.deleteJournalEntry(id: id).get()
        clock.advance(minute)

        let resent = await backend.writeRecordedJournalEntry(id: id, body: "録音した", tags: [], recording: recording)

        #expect(resent == .failure(.rejected(.journalEntryNotFound)))
    }

    @Test("想定内の失敗は Rejected で返し、そのとき確定した自動終了は保存する")
    func rejectedKeepsAutoEnd() async throws {
        let database = TemporaryDatabase()
        let clock = TestClock()
        let backend = database.backend(clock)
        let (session, _) = try inSession(try await backend.startSession(id: eventId()).get())
        clock.advance(day)

        #expect(
            await backend.operateSession(id: eventId(), kind: .pause, session: session.id)
                == .failure(.rejected(.noSessionInProgress)))
        let endedBy = try await database.connection().read { try String.fetchOne($0, sql: "SELECT ended_by FROM sessions") }
        #expect(endedBy == "AutoEnd")
    }

    @Test("タグの削除の途中で書き込みに失敗したら、どの記入も書き換えず、何も知らせない")
    func midWorkflowFailureWritesNothing() async throws {
        let database = TemporaryDatabase()
        let clock = TestClock()
        let backend = database.backend(clock)
        _ = try await backend.startSession(id: eventId()).get()
        clock.advance(minute)
        _ = try await backend.writeJournalEntry(id: entryId(), body: "1", tags: tags(["x", "y"])).get()
        clock.advance(minute)
        let later = try await backend.writeJournalEntry(id: entryId(), body: "2", tags: tags(["x"])).get()
        // 2件目の記入のタグを書き直すときに、SQLite が書き込みを断るようにする
        try await database.connection().write { db in
            try db.execute(
                sql: """
                    CREATE TRIGGER fail_second_entry BEFORE DELETE ON journal_entry_tags
                    WHEN OLD.entry_id = '\(later.id.rawValue)'
                    BEGIN SELECT RAISE(ABORT, '書き込みに失敗した'); END
                    """)
        }
        var events = await backend.subscribe().makeAsyncIterator()
        #expect(await events.next() == .connected)

        #expect(await backend.deleteTag(name: tag("x"), deletion: .detach) == .failure(.broken))

        #expect(try await tagsOfEntries(backend) == [tags(["x", "y"]), tags(["x"])])
        #expect(try await backend.getTags().get().tags.contains(tag("x")))
        _ = try await backend.changeAdvanceMode(mode(.manual, .auto)).get()
        #expect(await events.next() == .message(.advanceModeChanged(mode(.manual, .auto))))
    }

    @Test("SQLite でないファイルは読めないとして、上書きしない")
    func notADatabase() async throws {
        let database = TemporaryDatabase()
        try Data("これは SQLite のファイルではない".utf8).write(to: database.url)
        let before = try database.bytes()
        let backend = database.backend()

        #expect(await backend.getCurrentSession() == .failure(.broken))
        #expect(await backend.startSession(id: eventId()) == .failure(.broken))
        #expect(await backend.deleteJournalEntry(id: entryId()) == .failure(.broken))
        #expect(try database.bytes() == before)
    }

    @Test("読めない行がある記録は上書きせず、その行を残したまま Broken を返す")
    func unreadableRow() async throws {
        let database = TemporaryDatabase()
        _ = try await database.backend().startSession(id: eventId()).get()
        try await database.connection().write { try $0.execute(sql: "UPDATE sessions SET started_at = '壊れた時刻'") }

        let backend = database.backend()
        #expect(await backend.getCurrentSession() == .failure(.broken))
        #expect(await backend.startSession(id: eventId()) == .failure(.broken))
        #expect(await backend.getTimeline(before: nil) == .failure(.broken))

        let rows = try await database.connection().read { db in
            try (
                String.fetchAll(db, sql: "SELECT started_at FROM sessions"),
                Int.fetchOne(db, sql: "SELECT COUNT(*) FROM session_events")
            )
        }
        #expect(rows.0 == ["壊れた時刻"])
        #expect(rows.1 == 1)
    }

    @Test("新しい版のアプリが書いた記録は、読みも書きもせず NewerFormat を返す")
    func newerFormat() async throws {
        let database = TemporaryDatabase()
        _ = try await database.backend().startSession(id: eventId()).get()
        try await database.connection().write { try $0.execute(sql: "INSERT INTO grdb_migrations (identifier) VALUES ('v999')") }
        let before = try database.bytes()
        let backend = database.backend()

        #expect(await backend.getCurrentSession() == .failure(.storageFailed(.newerFormat)))
        #expect(await backend.startSession(id: eventId()) == .failure(.storageFailed(.newerFormat)))
        #expect(try database.bytes() == before)
    }

    @Test("時計が戻っても操作でき、記録済みのいちばん新しい時刻の 1ms 後で記録する")
    func clockGoesBack() async throws {
        let clock = TestClock()
        let backend = DeviceBackend(location: .inMemory, clock: { clock.now })
        clock.advance(10 * minute)
        let (session, _) = try inSession(try await backend.startSession(id: eventId()).get())
        clock.advance(-10 * minute)

        let paused = try await backend.operateSession(id: eventId(), kind: .pause, session: session.id).get()
        guard case .session(let serverTime, _, _, let state) = paused else {
            Issue.record("一時停止したのにセッションがない")
            return
        }
        #expect(state.kind == .focus)
        #expect(serverTime == at(10).adding(milliseconds: 1))
    }

    @Test("時計が止まっていても、続けて記録した時刻は前の記録より後になる")
    func clockStandsStill() async throws {
        let clock = TestClock()
        let backend = DeviceBackend(location: .inMemory, clock: { clock.now })
        let (session, _) = try inSession(try await backend.startSession(id: eventId()).get())
        _ = try await backend.operateSession(id: eventId(), kind: .pause, session: session.id).get()

        let resumed = try await backend.operateSession(id: eventId(), kind: .resume, session: session.id).get()
        guard case .session(let serverTime, _, _, _) = resumed else {
            Issue.record("再開したのにセッションがない")
            return
        }
        #expect(serverTime == at(0).adding(milliseconds: 2))
    }
}
