import NanaichiDomain

public enum OperateSessionError: Error, Hashable, Sendable {
    /// セッションの外では操作できない
    case noSessionInProgress
    /// 操作したセッションとは別のセッションが開いている。画面の表示が古いうちに押された
    /// （ほかの端末で終了して次のセッションを始めたなど）操作を、次のセッションに当てない
    case anotherSessionInProgress
    case operationRejected(OperationRejected)
    case eventIdConflict(EventIdConflict)
}

private func ensureSessionInProgress(_ open: Session?) -> Result<Session, OperateSessionError> {
    open.map(Result.success) ?? .failure(.noSessionInProgress)
}

private func ensureOperatedSession(_ operated: SessionId) -> (Session) -> Result<Session, OperateSessionError> {
    { open in open.id == operated ? .success(open) : .failure(.anotherSessionInProgress) }
}

/// 受け付けた操作を記録する。終了したなら、セッションを閉じて現在のセッションでなくする
private func record(
    _ store: some SessionStore, _ operation: RecordedSessionEvent<SessionOperation>
) -> (OperatedSession) throws -> Void {
    { operated in
        try store.appendSessionOperation(operated.session.id, operation)
        switch operated.state {
        case .ended(let ended): try store.closeSession(operated.session.id, ended)
        case .idle, .focus, .journal, .breakTime, .awaitingAdvance: break
        }
    }
}

/// セッション `session`（画面が出しているセッション）に操作を加える
/// （一時停止・再開・中断・集中の再開始・休憩スキップ・進める・終了）。
///
/// 同じ操作が記録済みなら再送として扱う → 現在のセッションの読み込み
/// → 操作したセッションかの判断 → その状態でできる操作かの判断 → 記録。時刻は呼び出し側が渡す
public func operateSession(
    _ store: some SessionStore, id: SessionEventId, kind: SessionOperationKind, session: SessionId, now: Instant
) throws -> Result<SessionSnapshot, OperateSessionError> {
    if let recorded = try store.findSessionByEventId(id) {
        return replayRecordedEvent(
            recorded, eventId: id, requested: .operation(kind), now: now, revision: try store.currentRevision())
            .mapError(OperateSessionError.eventIdConflict)
    }
    let operation = RecordedSessionEvent(id: id, event: SessionOperation(kind: kind, at: now))
    return try ensureSessionInProgress(loadOpenSession(store, now: now))
        .flatMap(ensureOperatedSession(session))
        .flatMap { $0.operate(operation).mapError(OperateSessionError.operationRejected) }
        .andThrough(record(store, operation))
        .tryMap { $0.session.snapshot(at: now, revision: try store.currentRevision()) }
}
