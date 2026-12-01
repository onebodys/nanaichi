import NanaichiDomain

public typealias WriteJournalEntryStore = SessionStore & JournalEntryStore

public enum WriteJournalEntryError: Error, Hashable, Sendable {
    case invalidInput(ValidationError)
    case noSessionInProgress
    /// 録音した時刻に、録音したときのセッションが終わっていた（ADR 0031）
    case recordedAfterSessionEnded
    /// 録音したときのセッションが記録にない（記録先が替わった、取り込んで消したなど）
    case sessionNotFound
    case tagLimitExceeded(TagLimitExceeded)
    case journalEntryNotFound(JournalEntryNotFound)
}

private struct ValidInput {
    let id: JournalEntryId
    let body: JournalEntryBody
    let tags: [TagName]
}

/// 記入を書くセッションと時刻。`openSession` は受け付けた時刻にいま開いているセッション（ADR 0010）、
/// `recording` は録音した時刻に録音したときのセッション（ADR 0031）
private enum WriteTarget {
    case openSession
    case recording(Recording)
}

private func parseInput(id: JournalEntryId, body: String, tags: [TagName])
    -> Result<ValidInput, WriteJournalEntryError>
{
    parseBody(body).flatMap { body in parseTags(tags).map { ValidInput(id: id, body: body, tags: $0) } }
        .mapError(WriteJournalEntryError.invalidInput)
}

/// 通信のやり直しで同じ記入が2回届いたら、1回目に記録したものを返す。削除した記入と同じ ID では書けない（ADR 0010）
private func replay(_ recorded: StoredJournalEntry) -> Result<JournalEntry, WriteJournalEntryError> {
    switch recorded {
    case .written(let entry): .success(entry)
    case .deleted(let deleted): .failure(.journalEntryNotFound(JournalEntryNotFound(id: deleted.id)))
    }
}

/// 記入を書くセッション。画面から書いた記入は、受け付けた時刻に開いているセッション。録音から来た記入は、
/// 録音したときのセッション（終わっていても探す）。どちらも先に自動終了を確定させてから読む
private func sessionToWriteIn(_ store: some WriteJournalEntryStore, _ target: WriteTarget, now: Instant) throws
    -> Result<Session, WriteJournalEntryError>
{
    let open = try loadOpenSession(store, now: now)
    switch target {
    case .openSession:
        return open.map(Result.success) ?? .failure(.noSessionInProgress)
    case .recording(let recording):
        return try store.findSession(recording.session).map(Result.success) ?? .failure(.sessionNotFound)
    }
}

/// セッション `session` の、書いた時刻のタイマーの状態に紐付けて書く。画面から書いた記入は受け付けた時刻に、
/// 録音から来た記入は録音した時刻に書く（録音した時刻が終了の時刻以前なら、終わったセッションにも書く）
private func entry(_ input: ValidInput, in session: Session, _ target: WriteTarget, now: Instant)
    -> Result<JournalEntry, WriteJournalEntryError>
{
    switch target {
    case .openSession:
        JournalEntry.write(
            id: input.id, body: input.body, tags: input.tags, sessionId: session.id, state: session.stateAt(now),
            now: now
        ).mapError { _ in .noSessionInProgress }
    case .recording(let recording):
        JournalEntry.writeRecorded(
            id: input.id, body: input.body, tags: input.tags, session: session, recordedAt: recording.recordedAt,
            now: now
        ).mapError { _ in .recordedAfterSessionEnded }
    }
}

private func write(_ store: some WriteJournalEntryStore, _ input: ValidInput, _ target: WriteTarget, now: Instant)
    throws -> Result<JournalEntry, WriteJournalEntryError>
{
    try sessionToWriteIn(store, target, now: now)
        .flatMap { session in entry(input, in: session, target, now: now) }
        .andThen { entry in
            try Tag.ensureWithinLimit(inUse: store.listTagsOfOtherEntries(input.id), kept: [], tags: input.tags)
                .mapError(WriteJournalEntryError.tagLimitExceeded)
                .map { _ in entry }
        }
        .andThrough(store.saveJournalEntry)
}

/// 入力の検証 → 同じ ID の記入が記録済みなら再送として扱う → 書くセッションの読み込み（自動終了の確定を含む）
/// → 書いた時刻のタイマーの状態に紐付けて書く → 使っているタグの種類が上限を超えないかの確認 → 記録。
/// セッションに書けるかを、タグの種類の上限より先に判断する（画面から書いた記入も録音から来た記入も同じ順）
private func writeEntry(
    _ store: some WriteJournalEntryStore, id: JournalEntryId, body: String, tags: [TagName], _ target: WriteTarget,
    now: Instant
) throws -> Result<JournalEntry, WriteJournalEntryError> {
    try parseInput(id: id, body: body, tags: tags).andThen { input in
        if let recorded = try store.findJournalEntry(input.id) { return replay(recorded) }
        return try write(store, input, target, now: now)
    }
}

/// ジャーナル記入を書く（GLOSSARY の「ジャーナル記入」）。受け付けた時刻に開いているセッションに書く。
/// セッションの外では書けない。自動終了の時刻を過ぎたセッションは、読み込むときに閉じる（`loadOpenSession`）ので書けない
public func writeJournalEntry(
    _ store: some WriteJournalEntryStore, id: JournalEntryId, body: String, tags: [TagName], now: Instant
) throws -> Result<JournalEntry, WriteJournalEntryError> {
    try writeEntry(store, id: id, body: body, tags: tags, .openSession, now: now)
}

/// Watch の録音から来たジャーナル記入を書く（GLOSSARY の「録音」、ADR 0031）。`id` は録音の ID で、
/// 同じ録音を送り直しても記入は1件になる。録音したときのセッションに録音した時刻で書き、録音した時刻にセッションが
/// 終わっていれば書かない（TS の `writeJournalEntry` に `recording` を添えたとき）
public func writeRecordedJournalEntry(
    _ store: some WriteJournalEntryStore, id: JournalEntryId, body: String, tags: [TagName], recording: Recording,
    now: Instant
) throws -> Result<JournalEntry, WriteJournalEntryError> {
    try writeEntry(store, id: id, body: body, tags: tags, .recording(recording), now: now)
}
