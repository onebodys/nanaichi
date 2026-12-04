import Foundation
import NanaichiDomain

/// アカウントの記録先（UserDO）で動く `Backend` と `TaskBackend`（TS の `createRemoteBackend` と `createTaskApi`）。
///
/// ログインしているあいだ、アプリの中で1つだけ作り、画面で共有する。HTTP の API に `Authorization: Bearer` を付けて送り、
/// 応答はドメインの型で検証する。ログインが切れていたら（`UNAUTHENTICATED`）、失敗を返す前に `onSignedOut` を呼ぶ。
/// アプリはそこでトークンを消し、この端末の記録先に戻す。
///
/// ログアウトするときは、アプリが `close()` を呼んで同期の接続をすべて閉じる（`onSignedOut` の中でもよい）。
/// 同時に複数の 401 が返ると `onSignedOut` は2回以上呼ばれうるので、アプリの側は何回呼ばれても同じ結果になるようにする
public actor AccountBackend: Backend, TaskBackend {
    private let api: ApiClient
    private let onSignedOut: @Sendable () -> Void
    private let clock: @Sendable () -> Instant
    private let openSocket: OpenSyncSocket
    private let scheduler: any SyncScheduler
    private var offset = ClockOffset(serverAheadMs: 0)
    private var connections: [UUID: SyncConnection] = [:]
    private var isClosed = false

    /// - Parameters:
    ///   - server: 開発では `http://localhost:…` などに替える
    ///   - session: テストでは `URLProtocol` を差し替えたものを渡す
    ///   - openSocket: 同期の WebSocket の開き方。nil なら `server` の `/api/ws` に Bearer で繋ぐ
    public init(
        token: SessionToken,
        server: URL = AccountServer.production,
        session: URLSession = .shared,
        clock: @escaping @Sendable () -> Instant = AccountBackend.systemClock,
        openSocket: OpenSyncSocket? = nil,
        scheduler: any SyncScheduler = SleepingSyncScheduler(),
        onSignedOut: @escaping @Sendable () -> Void
    ) {
        api = ApiClient(server: server, session: session, token: token, onSignedOut: onSignedOut)
        self.onSignedOut = onSignedOut
        self.clock = clock
        self.openSocket = openSocket ?? WebSocketSyncSocket.opener(server: server, token: token)
        self.scheduler = scheduler
    }

    public static let systemClock: @Sendable () -> Instant = {
        Instant(milliseconds: Int64((Date().timeIntervalSince1970 * 1000).rounded(.down)))
    }

    /// スナップショットを取りに行き、送ってから受け取るまでの端末の時刻で時計のずれを測る
    private func snapshot(_ request: ApiRequest) async -> Result<SessionSnapshot, BackendError> {
        let requestedAt = clock()
        let result = await api.call(request, as: SessionSnapshot.self)
        let receivedAt = clock()
        if case .success(let snapshot) = result {
            offset = ClockOffset.measure(
                .init(requestedAt: requestedAt, receivedAt: receivedAt, serverTime: snapshot.serverTime))
        }
        return result
    }

    // MARK: - Backend

    public func getCurrentSession() async -> Result<SessionSnapshot, BackendError> {
        await snapshot(.get("session", "current"))
    }

    public func startSession(id: SessionEventId) async -> Result<SessionSnapshot, BackendError> {
        await snapshot(.send(.post, "session", json: StartBody(id: id)))
    }

    public func operateSession(id: SessionEventId, kind: SessionOperationKind, session: SessionId) async
        -> Result<SessionSnapshot, BackendError>
    {
        await snapshot(.send(.post, "session", "commands", json: OperateBody(id: id, kind: kind, session: session)))
    }

    public func writeJournalEntry(id: JournalEntryId, body: String, tags: [TagName]) async
        -> Result<JournalEntry, BackendError>
    {
        await api.call(.send(.post, "journal-entries", json: WriteEntryBody(id: id, body: body, tags: tags)))
    }

    public func writeRecordedJournalEntry(id: JournalEntryId, body: String, tags: [TagName], recording: Recording) async
        -> Result<JournalEntry, BackendError>
    {
        await api.call(
            .send(
                .post, "journal-entries",
                json: WriteRecordedEntryBody(id: id, body: body, tags: tags, recording: recording)))
    }

    public func editJournalEntry(id: JournalEntryId, body: String, tags: [TagName]) async
        -> Result<JournalEntry, BackendError>
    {
        await api.call(.send(.patch, "journal-entries", id.rawValue, json: EditEntryBody(body: body, tags: tags)))
    }

    public func deleteJournalEntry(id: JournalEntryId) async -> Result<DeletedJournalEntry, BackendError> {
        await api.call(.send(.delete, "journal-entries", id.rawValue))
    }

    public func getTimeline(before: Instant?) async -> Result<TimelinePage, BackendError> {
        await api.call(.get("timeline", query: before.map { [("before", $0.iso8601)] } ?? []))
    }

    public func getTags() async -> Result<TagList, BackendError> {
        await api.call(.get("tags"))
    }

    public func getTagUsage() async -> Result<TagUsageList, BackendError> {
        await api.call(.get("tags", "usage"))
    }

    public func deleteTag(name: TagName, deletion: TagDeletion) async -> Result<DeletedTag, BackendError> {
        await api.call(.send(.delete, "tags", name.rawValue, json: deletion))
    }

    public func getStats(period: StatsPeriod, timeZone: TimeZoneName) async -> Result<StatsReport, BackendError> {
        await api.call(.get("stats", query: [("period", period.rawValue), ("timeZone", timeZone.identifier)]))
    }

    public func getJournalCalendar(month: JournalMonth, timeZone: TimeZoneName) async
        -> Result<JournalCalendar, BackendError>
    {
        await api.call(.get("journal-calendar", query: [("month", month.key), ("timeZone", timeZone.identifier)]))
    }

    public func getEntriesOnDate(date: LocalDate, timeZone: TimeZoneName) async
        -> Result<EntriesOnDate, BackendError>
    {
        await api.call(
            .get("journal-entries", "by-date", query: [("date", date.key), ("timeZone", timeZone.identifier)]))
    }

    public func getEntriesWithTag(tag: TagName, before: Instant?) async -> Result<TaggedEntriesPage, BackendError> {
        await api.call(
            .get("journal-entries", "by-tag", query: [("tag", tag.rawValue)] + (before.map { [("before", $0.iso8601)] } ?? [])))
    }

    public func getAdvanceMode() async -> Result<AdvanceMode, BackendError> {
        await api.call(.get("settings", "advance-mode"))
    }

    public func changeAdvanceMode(_ mode: AdvanceMode) async -> Result<AdvanceMode, BackendError> {
        await api.call(.send(.put, "settings", "advance-mode", json: mode))
    }

    public func clockOffset() -> ClockOffset { offset }

    // MARK: - アカウント

    /// ログインしている人（`GET /api/me`）。設定のアカウントの欄に出す
    public func getMe() async -> Result<AccountUser, BackendError> {
        await api.call(.get("me"), as: MeBody.self).map { AccountUser(name: $0.user.name, email: Sensitive($0.user.email)) }
    }

    /// アカウントを削除する（`DELETE /api/account`、GLOSSARY「アカウントの削除」、ADR 0037）。
    /// 記録とすべての端末のログインが消え、このトークンも使えなくなる。消せなければ何も変わらず、もう一度消せる。
    /// 手元のトークンを消して同期を閉じるのはアプリ（ログアウトと同じ）
    public func deleteAccount() async -> Result<Void, BackendError> {
        // Web の `DeletedAccountJsonSchema` と同じく、消し終えた（`deleted: true`）と言った応答だけを成功にする
        await api.call(.send(.delete, "account"), as: DeletedAccountBody.self).flatMap {
            $0.deleted ? .success(()) : .failure(.broken)
        }
    }

    // MARK: - 取り込み（ADR 0020）

    /// この Mac の閉じたセッションの束を、アカウントへ取り込む（`POST /api/imports`）。
    /// 429 は待って送り直せるよう、Retry-After とともに返す
    public func sendImportBatch(_ batch: ImportBatch) async -> Result<ImportReceipt, ImportCallError> {
        await api.callRetryingAfter(.send(.post, "imports", json: batch))
    }

    // MARK: - 同期メッセージ

    /// 受け取り始めるたびに、WebSocket の接続を1本張る（Web のタブごとの接続と同じ）
    public func subscribe() async -> AsyncStream<SyncEvent> {
        let (stream, continuation) = AsyncStream<SyncEvent>.makeStream()
        guard !isClosed else {
            continuation.finish()
            return stream
        }
        let connection = SyncConnection(
            openSocket: openSocket, scheduler: scheduler, deliver: continuation, onSignedOut: onSignedOut)
        let id = UUID()
        connections[id] = connection
        continuation.onTermination = { [weak self] _ in
            Task {
                await connection.close()
                await self?.forget(id)
            }
        }
        await connection.start()
        return stream
    }

    public func checkSyncConnection() async {
        for connection in connections.values {
            await connection.check()
        }
    }

    /// 同期の接続をすべて閉じ、受け取りのストリームを終える（`for await` が抜ける）。繋ぎ直しも止まる。
    /// 閉じたあとの `subscribe()` は、すぐ終わるストリームを返す。ログアウトで呼ぶ
    public func close() async {
        isClosed = true
        let closing = connections.values
        connections = [:]
        for connection in closing {
            await connection.close()
        }
    }

    private func forget(_ id: UUID) {
        connections[id] = nil
    }

    // MARK: - TaskBackend

    public func getTaskSetting() async -> Result<TaskSetting, BackendError> {
        await api.call(.get("settings", "tasks"))
    }

    public func changeTaskSetting(_ setting: TaskSetting) async -> Result<TaskSetting, BackendError> {
        await api.call(.send(.put, "settings", "tasks", json: setting))
    }

    public func getTasks() async -> Result<TaskList, BackendError> {
        await api.call(.get("tasks"))
    }

    public func createTask(id: TaskId, title: TaskTitle) async -> Result<TodoTask, BackendError> {
        await api.call(.send(.post, "tasks", json: CreateTaskBody(id: id, title: title)))
    }

    public func renameTask(id: TaskId, title: TaskTitle) async -> Result<TodoTask, BackendError> {
        await api.call(.send(.patch, "tasks", id.rawValue, json: RenameTaskBody(title: title)))
    }

    public func completeTask(id: TaskId) async -> Result<TodoTask, BackendError> {
        await api.call(.send(.post, "tasks", id.rawValue, "complete"))
    }

    public func reopenTask(id: TaskId) async -> Result<TodoTask, BackendError> {
        await api.call(.send(.post, "tasks", id.rawValue, "reopen"))
    }

    public func deleteTask(id: TaskId) async -> Result<DeletedTask, BackendError> {
        await api.call(.send(.delete, "tasks", id.rawValue))
    }
}

/// ログインしている人。メールアドレスは個人情報なので包む（AGENTS.md「境界での検証と PII」）
public struct AccountUser: Hashable, Sendable {
    public let name: String
    public let email: Sensitive<String>

    public init(name: String, email: Sensitive<String>) {
        self.name = name
        self.email = email
    }
}

/// `DELETE /api/account` の応答（Web の `DeletedAccountJsonSchema`）
private struct DeletedAccountBody: Decodable {
    let deleted: Bool
}

/// `GET /api/me` の応答。ID と画像は使わないので読まない
private struct MeBody: Decodable {
    struct User: Decodable {
        let name: String
        let email: String
    }

    let user: User
}

// リクエストの本文。フィールドの名前は Web の API のまま

private struct StartBody: Encodable {
    let id: SessionEventId
}

private struct OperateBody: Encodable {
    let id: SessionEventId
    let kind: SessionOperationKind
    let session: SessionId
}

private struct WriteEntryBody: Encodable {
    let id: JournalEntryId
    let body: String
    let tags: [TagName]
}

/// `recording` は録音した時刻（ISO 8601）と録音したときのセッション（`POST /api/journal-entries` の `recording`）
private struct WriteRecordedEntryBody: Encodable {
    let id: JournalEntryId
    let body: String
    let tags: [TagName]
    let recording: Recording
}

private struct EditEntryBody: Encodable {
    let body: String
    let tags: [TagName]
}

private struct CreateTaskBody: Encodable {
    let id: TaskId
    let title: TaskTitle
}

private struct RenameTaskBody: Encodable {
    let title: TaskTitle
}
