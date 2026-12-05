import NanaichiDomain
import NanaichiPresentation
import NanaichiWatchLink
import WatchConnectivity

/// Watch とのつなぎ（ADR 0031）。記録を書くのは iPhone だけなので、Watch の頼みはいまの記録先に通して答え、
/// 手元のスナップショットが替わったら Watch に知らせる。
///
/// Watch が振動で知らせる範囲（ADR 0033）も受け取って覚える。その範囲の切り替わりは、iPhone で通知しない
///
/// Watch が頼むと、iPhone のアプリが裏で起こされることがある。起こされたときも頼みに答えられるよう、
/// アプリの部品を作ったところで WatchConnectivity を動かし始める
final class WatchRelay: NSObject, WCSessionDelegate, @unchecked Sendable {
    // WCSession は使う側が排他しなくてよい（どのスレッドから呼んでもよい）。記録先はメインアクターで読む
    private let session: WCSession? = WCSession.isSupported() ? .default : nil
    /// いまの記録先とその印。`activate` で1回だけ決め、そのあとは読むだけ
    private var recordStore: @MainActor () -> (any Backend, RecordStoreTag) = {
        preconditionFailure("WatchRelay を動かす前に頼みが届いた")
    }
    /// Watch に置いておく最新のスナップショット。Watch とつながったとき（動き始めた・Watch にアプリが入った）にも置き直す。
    /// 読むのも、application context に置くのもメインアクターだけで行い、古いものが新しいものを上書きしないようにする
    @MainActor private var latest = PhoneSnapshotLoading.waiting
    /// Watch が振動で知らせる範囲と、Watch がそれを伝えた順の番号。iPhone の通知の予約は、この範囲の切り替わりを除く。
    /// iPhone のアプリが裏で止められて起動し直しても範囲を忘れないよう、この端末に残しておく（忘れると、Watch が振動で
    /// 知らせる切り替わりを通知にも予約し直し、二重になる）。範囲には期限があるので、古いものが残っていても害はない
    @MainActor private(set) var vibration = restoredVibration()
    /// 範囲が替わったときに、通知を予約し直して終わるまで待つ。`activate` で1回だけ決める
    private var vibrationChanged: @MainActor () async -> Void = {}
    /// Watch に答えるスナップショットを、答える前に iPhone の画面に反映し、通知の予約し直しが終わるまで待つ。`activate` で1回だけ決める
    private var snapshotAnswered: @MainActor (PhoneSnapshot) async -> Void = { _ in }
    /// Watch から届いた録音を置くフォルダと、文字にして書く録音があるときに呼ぶもの（Issue #74）。`receiveRecordings` で1回だけ決める
    private var recordings: (folder: RecordingFolder, waiting: @MainActor () -> Void)?

    /// Watch とつなぎ始める。`recordStore` はいまの記録先とその印で、ログイン・ログアウトで替わるので、頼みが届くたびに読む。
    /// `vibrationChanged` は、Watch が振動で知らせる範囲が替わったときに、通知を予約し直して終わるまで待つ。
    /// `snapshotAnswered` は、Watch に答えるスナップショットを iPhone の画面に反映し、通知の予約し直しが終わるまで待つ
    func activate(
        recordStore: @escaping @MainActor () -> (any Backend, RecordStoreTag),
        vibrationChanged: @escaping @MainActor () async -> Void,
        snapshotAnswered: @escaping @MainActor (PhoneSnapshot) async -> Void
    ) {
        self.recordStore = recordStore
        self.vibrationChanged = vibrationChanged
        self.snapshotAnswered = snapshotAnswered
        session?.delegate = self
        session?.activate()
    }

    /// Watch から届いた録音を `folder` に置き、文字にして書く録音があるときに `waiting` を呼ぶ（Issue #74）。`activate` の前に呼ぶ。
    /// Watch とつながったときにも呼ぶ（前に置いた録音を、文字にし直す）
    func receiveRecordings(into folder: RecordingFolder, waiting: @escaping @MainActor () -> Void) {
        recordings = (folder, waiting)
    }

    /// Watch に録音の結果を返せるか。返せないうちに書くと、Watch が録音を消せなくなる
    var canTellRecordingOutcome: Bool {
        guard let session else { return false }
        return session.activationState == .activated && session.isPaired && session.isWatchAppInstalled
    }

    /// 録音の結果を Watch に返し、返せたら true。Watch に届かないあいだは OS が預かり、Watch のアプリが次に動いたときに届く。
    /// WatchConnectivity が動いていない・ペアの Watch がない・Watch にアプリがないときは返せない（呼ぶ側は録音を消さずに残す）
    func tell(_ outcome: RecordingOutcome) -> Bool {
        guard canTellRecordingOutcome, let session else { return false }
        session.transferUserInfo([WatchLinkCoding.recordingOutcomeKey: WatchLinkCoding.encode(outcome)])
        return true
    }

    /// 手元のスナップショットが替わった。Watch がいま届かなくても、届くようになったときに最新のものが渡るよう置いておき、
    /// 届くなら今すぐも送る
    @MainActor
    func snapshotChanged(_ snapshot: PhoneSnapshot) {
        latest = latest.applying(snapshot)
        deliverLatest(sendingNow: true)
    }

    @MainActor
    private func deliverLatest(sendingNow: Bool) {
        guard let session, case .loaded(let snapshot) = latest, session.activationState == .activated,
            session.isPaired, session.isWatchAppInstalled
        else { return }
        let data = WatchLinkCoding.encode(PhoneMessage.snapshot(snapshot))
        try? session.updateApplicationContext([WatchLinkCoding.latestKey: data])
        if sendingNow, session.isReachable { session.sendMessageData(data, replyHandler: nil) }
    }

    /// 頼みをいまの記録先に通す（`answerWatch`）
    @MainActor
    private func answer(_ message: WatchMessage) async -> PhoneMessage {
        switch message {
        // 通知を予約し直し終えてから答える。Watch は答えを受け取ってから振動で知らせ始めるので、
        // その範囲の通知が残ったまま Watch も振動する、ということがない
        // 前に伝えられたものより前に伝えたもの（遅れて届いた）は捨て、受け取ったとは答えない
        // （Watch がその範囲を iPhone が持っていると思わないように）。同じ頼みの送り直しは、受け取ったと答える
        case .vibration(let told):
            guard let applied = vibration.applying(told) else {
                return .refused(message: "前に届いた頼みより古い頼みです。")
            }
            guard applied != vibration else { return .accepted }
            vibration = applied
            UserDefaults.standard.set(WatchLinkCoding.encode(applied), forKey: vibrationKey)
            await vibrationChanged()
            return .accepted
        case .current, .start, .operate:
            return await answerWatch(message, recordStore: recordStore, answered: snapshotAnswered)
        }
    }

    // MARK: - WCSessionDelegate

    func session(_ session: WCSession, didReceiveMessageData messageData: Data, replyHandler: @escaping (Data) -> Void) {
        let reply = UncheckedSendable(replyHandler)
        guard let message = WatchLinkCoding.decode(WatchMessage.self, from: messageData) else {
            reply.value(WatchLinkCoding.encode(PhoneMessage.refused(message: "iPhone のアプリを新しくしてください。")))
            return
        }
        Task { @MainActor [self] in
            let answer = await answer(message)
            reply.value(WatchLinkCoding.encode(answer))
            // 答えたスナップショットも、Watch に置いておく最新にする（答えは Watch に直接届くので、送り直さない）
            switch answer {
            case .snapshot(let snapshot):
                latest = latest.applying(snapshot)
                deliverLatest(sendingNow: false)
            case .refused, .accepted: break
            }
        }
    }

    func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: (any Error)?)
    {
        Task { @MainActor [recordings] in
            deliverLatest(sendingNow: false)
            recordings?.waiting()
        }
    }

    /// Watch に届くようになった。前に文字にできなかった録音を書き直す（Watch はこのとき、結果が届いていない録音を送り直す）
    func sessionReachabilityDidChange(_ session: WCSession) {
        guard session.isReachable else { return }
        Task { @MainActor [recordings] in recordings?.waiting() }
    }

    /// Watch から録音が届いた。WatchConnectivity はこの関数から戻るとファイルを消すので、その前にフォルダへ移す。
    /// 移せなかったら何もしない（Watch は結果が届くまで音声を残し、つながり直したときに送り直す）
    func session(_ session: WCSession, didReceive file: WCSessionFile) {
        guard let recordings, let data = file.metadata?[WatchLinkCoding.recordingKey] as? Data,
            let recording = WatchLinkCoding.decode(WatchRecording.self, from: data),
            (try? recordings.folder.adopt(recording, audio: file.fileURL)) != nil
        else { return }
        Task { @MainActor in recordings.waiting() }
    }

    /// Watch にアプリが入った・ペアの Watch が替わった
    /// Watch にアプリが入った・ペアの Watch が替わった。結果を返せるようになったかもしれないので、残っている録音も書き直す
    func sessionWatchStateDidChange(_ session: WCSession) {
        Task { @MainActor [recordings] in
            deliverLatest(sendingNow: false)
            recordings?.waiting()
        }
    }

    func sessionDidBecomeInactive(_ session: WCSession) {}

    /// ペアの Watch を替えると止まる。次の Watch とつなぐため、動かし直す
    func sessionDidDeactivate(_ session: WCSession) {
        session.activate()
    }
}

/// Watch に送る記録先の印を作る。記録先の ID（`RecordStoreIds`）はこの端末に残しておく。iPhone のアプリが裏で終了させられ、
/// Watch の頼みで起こされても、同じ記録先なら Watch が持っている ID と同じになり、起こした頼みを「表示が古い」と断らない。
/// 記録先を開いた順（`RecordStoreGeneration`）は起動ごとに数え直す
@MainActor
final class WatchRecordStoreTags {
    private var ids: RecordStoreIds
    private let launch = UUID().uuidString
    private var opened = 0
    /// 起動して、残っていた記録先を開いているところ。それより後に開くのは、ログイン・ログアウト・ログインが切れたとき
    private var launching = true

    /// `reusesSaved` が false なら前の ID を使わない（この端末の記録先の変更の番号が 0 から数え直しになるとき）
    init(reusesSaved: Bool) {
        let saved =
            reusesSaved
            ? UserDefaults.standard.data(forKey: recordStoreIdsKey).flatMap {
                WatchLinkCoding.decode(RecordStoreIds.self, from: $0)
            } : nil
        ids = saved ?? RecordStoreIds(newId: newRecordStoreId)
        save()
    }

    /// 記録先を開くときの印。`isDevice` はこの端末の記録先か
    func tag(opening isDevice: Bool) -> RecordStoreTag {
        let opening: RecordStoreIds.Opening =
            isDevice ? .device : launching ? .restoredAccount : .signedInAccount
        let id = ids.id(opening: opening, newId: newRecordStoreId)
        save()
        opened += 1
        return RecordStoreTag(store: id, generation: RecordStoreGeneration(launch: launch, opened: opened))
    }

    /// 起動して、残っていた記録先を開き終えた
    func launched() { launching = false }

    private func save() {
        UserDefaults.standard.set(WatchLinkCoding.encode(ids), forKey: recordStoreIdsKey)
    }
}

/// 前の版で `RecordStoreTags` と呼んでいたものと同じ形なので、キーはそのまま使う
private let recordStoreIdsKey = "watchRecordStoreTags"

private func newRecordStoreId() -> RecordStoreId { RecordStoreId(UUID().uuidString) }

/// この端末に残しておく、Watch が振動で知らせる範囲のキー
private let vibrationKey = "watchVibration"

/// 前に起動していたときに受け取った、Watch が振動で知らせる範囲。なければ（読めなければ）何も伝えられていない
private func restoredVibration() -> ToldWatchVibration {
    UserDefaults.standard.data(forKey: vibrationKey)
        .flatMap { WatchLinkCoding.decode(ToldWatchVibration.self, from: $0) } ?? .none
}

/// WatchConnectivity が渡す返事の関数は Sendable と書かれていないが、どのスレッドから呼んでもよい
struct UncheckedSendable<Value>: @unchecked Sendable {
    let value: Value
    init(_ value: Value) { self.value = value }
}
