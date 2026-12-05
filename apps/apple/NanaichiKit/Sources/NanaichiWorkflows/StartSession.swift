import NanaichiDomain

public typealias StartSessionStore = SessionStore & AdvanceModeStore

public enum StartSessionError: Error, Hashable, Sendable {
    /// 同時に持てるセッションは1つまで
    case sessionAlreadyInProgress(SessionId)
    /// 同じ開始の再送で、開始したセッションのあとに別のセッションが始まっている（開いていても閉じていても）。
    /// 画面の表示が古いうちに送り直された開始に、終えたセッションの様子を返さない
    case laterSessionStarted
    case eventIdConflict(EventIdConflict)
}

private func ensureNoSessionInProgress(_ open: Session?) -> Result<Void, StartSessionError> {
    open.map { .failure(.sessionAlreadyInProgress($0.id)) } ?? .success(())
}

/// 同じ開始の再送で、開始したセッションが最新のセッションでなければ断る。再送の判断より先に行う。
/// 再送は記録したセッションの様子をいまの変更の番号で返すので、あとに始まったセッションがあると、終えたセッションの様子を
/// 次のセッションの変更の番号で返してしまう（画面は次のセッションの代わりに終えたセッションを出す。ADR 0034）
private func ensureLatestSession(_ store: some SessionStore, recorded: Session) throws -> Result<Session, StartSessionError>
{
    try store.findLatestSessionId() == recorded.id ? .success(recorded) : .failure(.laterSessionStarted)
}

/// セッションを開始する（GLOSSARY の「開始」）。
///
/// 現在のセッションの読み込み（自動終了の時刻を過ぎたセッションは閉じる、`loadOpenSession`）
/// → 同じ開始が記録済みなら再送として扱う（開始したセッションのあとに別のセッションが始まっていれば断る）
/// → 現在のセッションがないことの確認 → 開始（そのときのフェーズの進め方で計算する） → 記録。
///
/// 時刻と新しいセッションの ID は呼び出し側が渡す（ドメインとワークフローは時計と乱数を読まない）
public func startSession(
    _ store: some StartSessionStore, id: SessionEventId, now: Instant, newSessionId: SessionId
) throws -> Result<SessionSnapshot, StartSessionError> {
    let open = try loadOpenSession(store, now: now)
    if let recorded = try store.findSessionByEventId(id) {
        return try ensureLatestSession(store, recorded: recorded)
            .andThen { session in
                replayRecordedEvent(
                    session, eventId: id, requested: .start, now: now, revision: try store.currentRevision())
                    .mapError(StartSessionError.eventIdConflict)
            }
    }
    return try ensureNoSessionInProgress(open)
        .tryMap {
            Session.start(
                id: newSessionId, startEventId: id, now: now,
                advanceModeChanges: try store.loadAdvanceModeChanges())
        }
        .andThrough(store.saveStartedSession)
        .tryMap { $0.snapshot(at: now, revision: try store.currentRevision()) }
}
