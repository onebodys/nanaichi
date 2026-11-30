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

/// 操作したセッションとは別のセッションが開いていれば断る。再送の判断より先に行い、終えたセッションの様子を
/// 次のセッションの変更の番号で返さない（返すと、画面は次のセッションの代わりに終えたセッションを出す）
private func ensureNoOtherSession(_ open: Session?, operated: SessionId) -> Result<Session?, OperateSessionError> {
    guard let open, open.id != operated else { return .success(open) }
    return .failure(.anotherSessionInProgress)
}

/// 同じ操作が記録済みなら、記録したときのセッションの今の様子を返す。記録したセッションが違えば ID の衝突
private func replay(
    _ recorded: Session, session: SessionId, eventId: SessionEventId, kind: SessionOperationKind, now: Instant,
    revision: Revision
) -> Result<SessionSnapshot, OperateSessionError> {
    guard recorded.id == session else { return .failure(.eventIdConflict(EventIdConflict(eventId: eventId))) }
    return replayRecordedEvent(recorded, eventId: eventId, requested: .operation(kind), now: now, revision: revision)
        .mapError(OperateSessionError.eventIdConflict)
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
/// 現在のセッションの読み込み → 操作したセッションとは別のセッションが開いていれば断る
/// → 同じ操作が記録済みなら再送として扱う（記録したセッションが違えば ID の衝突）
/// → その状態でできる操作かの判断 → 記録。時刻は呼び出し側が渡す
public func operateSession(
    _ store: some SessionStore, id: SessionEventId, kind: SessionOperationKind, session: SessionId, now: Instant
) throws -> Result<SessionSnapshot, OperateSessionError> {
    try ensureNoOtherSession(try loadOpenSession(store, now: now), operated: session)
        .andThen { open in
            if let recorded = try store.findSessionByEventId(id) {
                return replay(
                    recorded, session: session, eventId: id, kind: kind, now: now,
                    revision: try store.currentRevision())
            }
            let operation = RecordedSessionEvent(id: id, event: SessionOperation(kind: kind, at: now))
            return try ensureSessionInProgress(open)
                .flatMap { $0.operate(operation).mapError(OperateSessionError.operationRejected) }
                .andThrough(record(store, operation))
                .tryMap { $0.session.snapshot(at: now, revision: try store.currentRevision()) }
        }
}
