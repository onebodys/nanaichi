import Foundation
import NanaichiDomain
import NanaichiPresentation
import Observation

/// タイマーとジャーナル記入の画面の状態と操作（Web の use-session-timer.ts と use-timeline.ts の書く部分）。
///
/// - 現在のセッションを読み込み、刻みごとに端末の時刻で状態を計算し直す（ADR 0003）
/// - 時間が過ぎてフェーズが切り替わったら音で知らせ、これからの切り替わりは通知に予約しておく
/// - 操作は記録先に送り、返ってきたスナップショットに置き換える。ほかの画面での変更は同期メッセージで届く
///
/// 記録先が `Backend` のどちらの実装かは知らない（ADR 0019「画面は記録先を知らない」）
@Observable
@MainActor
final class TimerModel {
    private(set) var loading: TimerLoading = .loading
    private(set) var deviceNow: Instant
    /// 完了セット数と日付を数える時刻。`statsRefreshKey` が変わったとき（完了セットが増えうるときと日付が変わったとき）
    /// だけ進める。タイムラインやカレンダーは、刻みのたび（0.25 秒ごと）に描き直さず、これで数える（Issue #44）
    private(set) var countingNow: Instant
    /// 操作を送っている途中。ボタンを押せなくして、二重に送らないようにする
    private(set) var pending = false
    /// 記録先を替えて、もう使わない（`release()`）。遅れて届いた応答で状態を変えたり通知を予約したりしない
    private var released = false
    /// 直前の操作の失敗
    private(set) var errorMessage: String?
    /// 直前の記入の失敗
    private(set) var writeErrorMessage: String?
    private(set) var todayFocus: TodayFocus = .unknown
    /// 終了したセッションの記入の数（セッションのまとめに出す）
    private(set) var endedEntries: EntryCount = .notYetCounted
    /// ジャーナル記入の入力欄にカーソルを置く頼み。増えるたびに置く
    private(set) var journalFocusRequests = 0
    /// メニューバーの表示。値が変わったとき（1秒に1回まで）だけ書き換え、刻みのたびにメニューバーを描き直さない
    private(set) var menuBarLabel = menuBarLabelOf(.loading)

    @ObservationIgnored private let backend: any Backend
    @ObservationIgnored private let clock: AppClock
    @ObservationIgnored private let alert: PhaseAlertPlayer
    @ObservationIgnored private let notifications: PhaseNotificationScheduler
    @ObservationIgnored private let alertSettings: () -> AlertSettings
    @ObservationIgnored private var watch = PhaseChangeWatch()
    /// アプリが音を鳴らせず、通知が音で知らせている（`handOverAlertsToNotifications` から `takeBackAlerts` まで）。
    /// その間に届いたスナップショットで予約し直しても、音の鳴る予約のままにする
    @ObservationIgnored private var alertsHandedOver: Bool
    /// 今日の集中時間を読み込み直すかを決める値。完了セットが増えうるときだけ読み込み直す（ADR 0014）
    @ObservationIgnored private var todayFocusKey: StatsRefreshKey?
    @ObservationIgnored private var countedEndedSession: SessionId?
    /// まとめの記入を数え始めた回数。最後に数え始めたものの答えだけを使う
    @ObservationIgnored private var endedEntriesCounting = 0
    /// セッション中は App Nap で刻みが遅れないようにする（音が遅れて鳴らないように）。Mac のためのもの
    @ObservationIgnored private var activity: NSObjectProtocol?
    /// 手元のスナップショットが替わったときに呼ぶ。iPhone はこれで Watch に知らせる（ADR 0031）
    @ObservationIgnored var snapshotChanged: (Received) -> Void = { _ in }
    /// Watch が振動で知らせる範囲。iPhone はその切り替わりを通知しない（ADR 0033）。Mac は Watch とつながないので、いつも `off`
    @ObservationIgnored var watchVibration: () -> WatchVibration = { .off }

    /// 刻みの間隔。表示は秒単位なので、秒の変わり目から遅れても 1/4 秒まで
    private static let tick = Duration.milliseconds(250)

    init(
        backend: any Backend, clock: AppClock, alert: PhaseAlertPlayer, notifications: PhaseNotificationScheduler,
        alertSettings: @escaping () -> AlertSettings, alertsHandedOver: Bool = false
    ) {
        self.alertsHandedOver = alertsHandedOver
        self.backend = backend
        self.clock = clock
        self.alert = alert
        self.notifications = notifications
        self.alertSettings = alertSettings
        let now = clock.now()
        deviceNow = now
        countingNow = now
    }

    var view: TimerView { .of(loading, deviceNow: deviceNow) }

    /// 時計のずれで補正した、記録先の今の時刻の見積もり
    var serverNow: Instant { loading.received?.serverNow(deviceNow: deviceNow) ?? deviceNow }

    /// スタッツと今日の集中時間を読み込み直すきっかけ。完了セットが増えうるときと日付が変わったときだけ変わる
    var statsRefreshKey: StatsRefreshKey { .of(view, serverNow: serverNow, timeZone: deviceTimeZone()) }

    // MARK: - 動かし続ける

    /// 読み込み、同期メッセージを受け取り、刻み続ける。アプリが動いている間ずっと呼んだままにする
    func run() async {
        await withTaskGroup(of: Void.self) { group in
            group.addTask { await self.receiveSyncEvents() }
            group.addTask { await self.keepTicking() }
        }
    }

    private func keepTicking() async {
        while !Task.isCancelled {
            advanceClock()
            try? await Task.sleep(for: Self.tick)
        }
    }

    private func receiveSyncEvents() async {
        for await event in await backend.subscribe() {
            switch event {
            // 受け取り始めたとき（繋ぎ直したとき）は、届かなかった変更があるかもしれないので読み込み直す
            // 取り込んだ記録は届かないので、繋ぎ直したときと同じく読み込み直す（ADR 0020、Web と同じ）
            case .connected, .message(.recordsImported): await load()
            case .message(.sessionChanged(let snapshot)):
                // 送った時刻がわからないので、記録先が直前に測った時計のずれを使う
                apply(Received(snapshot: snapshot, offset: await backend.clockOffset()))
            case .message(.journalEntrySaved), .message(.journalEntryDeleted), .message(.tagDeleted),
                .message(.advanceModeChanged), .message(.taskSaved), .message(.taskDeleted),
                .message(.taskSettingChanged):
                // 進め方の変更は sessionChanged もあわせて届く。記入とタグはタイムラインとタグの一覧が受け取る
                break
            }
        }
    }

    private func advanceClock() {
        deviceNow = clock.now()
        let snapshot = loading.received?.snapshot
        let state: TimerState? =
            switch snapshot {
            case .session(_, _, let session, _): session.stateAt(serverNow)
            case .noSession, nil: nil
            }
        if let to = watch.observe(snapshot, state) {
            alert.play(to: to.kind, settings: alertSettings())
        }
        refreshDerivedCounts()
        refreshMenuBarLabel()
    }

    private func refreshMenuBarLabel() {
        let label = menuBarLabelOf(view)
        if label != menuBarLabel { menuBarLabel = label }
    }

    // MARK: - 記録先とのやり取り

    /// 記録先を呼び、受け取ったスナップショットを、記録先がそのやり取りで測った時計のずれと組にする
    private func receive(_ call: () async -> Result<SessionSnapshot, BackendError>) async
        -> Result<Received, BackendError>
    {
        let result = await call()
        let offset = await backend.clockOffset()
        return result.map { Received(snapshot: $0, offset: offset) }
    }

    private func load() async {
        switch await receive({ await backend.getCurrentSession() }) {
        case .success(let received): apply(received)
        case .failure: loading = loading.failingToLoad()
        }
    }

    /// 届いたスナップショットに置き換え、スナップショットが替わったら通知を予約し直す。
    /// `notifiesWatch` が false なら Watch に知らせない（Watch の頼みの答えは、iPhone が確かめ終えてから答えとして届ける）
    private func apply(_ received: Received, notifiesWatch: Bool = true) {
        guard !released else { return }
        let before = loading.received?.snapshot
        loading = loading.applying(received)
        deviceNow = clock.now()
        refreshMenuBarLabel()
        guard let current = loading.received, current.snapshot != before else { return }
        let after = current.snapshot
        if notifiesWatch { snapshotChanged(current) }
        scheduleNotifications(for: after)
        holdActivity(during: view.isInSession)
        refreshDerivedCounts()
    }

    private func send(_ call: @escaping () async -> Result<SessionSnapshot, BackendError>) {
        pending = true
        errorMessage = nil
        Task {
            switch await receive(call) {
            case .success(let received): apply(received)
            case .failure(let error):
                errorMessage = operationErrorMessageOf(error)
                // 別の画面で操作したなどで食い違っているかもしれないので、今の状態を読み込み直す
                if error != .unreachable { await load() }
            }
            pending = false
        }
    }

    // MARK: - 操作

    func start() {
        // 通知の許可は、開始ボタンを押した操作の中で求める（Web と同じ）
        if alertSettings().notification { notifications.requestAuthorization() }
        let id = newEventId()
        send { [backend] in await backend.startSession(id: id) }
    }

    /// 画面に出しているセッション `session` に操作を加える。ボタンやメニューを描いたときのセッションを渡す
    /// （押したときの `view` を読み直すと、描き直す前に届いた次のセッションに当たる）
    func operate(_ kind: SessionOperationKind, session: SessionId) {
        let id = newEventId()
        send { [backend] in await backend.operateSession(id: id, kind: kind, session: session) }
    }

    /// その操作をいまできるか。メニューの項目を押せるかに使う
    func canOperate(_ kind: SessionOperationKind) -> Bool {
        guard !pending, case .inSession(_, _, let operations) = view else { return false }
        return operations.contains(kind)
    }

    var canStart: Bool {
        guard !pending else { return false }
        switch view {
        case .noSession, .ended: return true
        case .loading, .loadFailed, .inSession: return false
        }
    }

    func focusJournal() {
        journalFocusRequests += 1
    }

    func reload() {
        loading = .loading
        Task { await load() }
    }

    /// ジャーナル記入を書く。書けたら true。書くと自動終了の時刻が延びるので、セッションの変更も同期メッセージで届く。
    /// 書いた記入は同期メッセージでタイムラインに届く。ID は入力欄が決め、送れなかった記入を送り直すときは
    /// 同じ ID で送る（ADR 0010。`JournalDraft`）
    func write(_ submission: JournalSubmission) async -> Bool {
        writeErrorMessage = nil
        switch await backend.writeJournalEntry(id: submission.id, body: submission.body, tags: submission.tags) {
        case .success:
            return true
        case .failure(let error):
            writeErrorMessage = writeErrorMessageOf(error)
            return false
        }
    }

    // MARK: - 通知

    /// 通知を予約し直す。通知に知らせを任せている間は知らせ方の音色で鳴らし、それ以外はアプリが鳴らすので鳴らさない
    /// 刻みより先に呼ばれることがある（裏で起こされた直後など）ので、今の時刻は刻みの時刻ではなく時計から読む
    private func scheduleNotifications(for snapshot: SessionSnapshot) {
        let settings = alertSettings()
        let now = loading.received?.serverNow(deviceNow: clock.now()) ?? clock.now()
        notifications.reschedule(
            phaseNotificationPlanOf(snapshot, now: now, settings: settings, watch: watchVibration()),
            sound: alertsHandedOver && settings.sound ? settings : nil)
    }

    /// 通知の許可を求める（設定で通知を出すにしたとき）
    func requestNotificationAuthorization() {
        notifications.requestAuthorization()
    }

    /// 知らせ方の設定を変えたら、通知を出すかどうかを予約にも当てる
    func alertSettingsChanged() {
        if let snapshot = loading.received?.snapshot { scheduleNotifications(for: snapshot) }
    }

    /// Watch が振動で知らせる範囲が替わったら、通知を予約し直し、終わるまで待つ。
    /// Watch は iPhone が待ち終えてから振動で知らせ始めるので、同じ切り替わりを通知と振動の両方で知らせない
    ///
    /// まだ読み込んでいなければ（Watch の頼みで裏で起動した直後）、先に読み込んで予約し直す。範囲を閉じた・縮めたときに、
    /// 前に消した通知を答える前に戻すため（答えたあとアプリはすぐ止められることがある）。読み込めなければ、前に予約した通知の
    /// うち範囲の中のものだけを消す（範囲の外になった通知は、次に読み込めたときに戻る）
    func watchVibrationChanged() async {
        if loading.received == nil { await loadWithin(Self.loadBeforeAnsweringWatch) }
        if let snapshot = loading.received?.snapshot {
            scheduleNotifications(for: snapshot)
        } else {
            notifications.withdraw(coveredBy: watchVibration())
        }
        await notifications.settle()
    }

    /// Watch の頼みを記録先に通して受け取ったスナップショットを反映し、通知の予約し直しが終わるまで待つ（iPhone だけ）。
    /// Watch の頼みで裏で起こされたアプリは、Watch に答えたあとすぐ止められることがある。アカウントの記録先では、操作の応答は
    /// 頼んだ側にしか返らず、同期の接続も裏では切れていることがあるので、同期メッセージを待たずにここで反映する。
    /// 反映しないと、Watch で終えたセッションの通知が残り、Watch が範囲を閉じたときに古いスナップショットで予約し直してしまう
    func applyAnsweredToWatch(_ received: Received) async {
        apply(received, notifiesWatch: false)
        await notifications.settle()
    }

    /// Watch の録音を記入にしたあと、記入したセッション `sessions` のどれかが開いていれば、今の様子を読み直して反映し、
    /// Watch にも知らせる（iPhone だけ、Issue #74）。開いているセッションに書くと自動終了の時刻が延びるが、アカウントの記録先では
    /// 同期の接続が裏で切れていることがあるので、同期メッセージを待たない。画面が自動終了したと見ていても、記入で延びていることが
    /// あるので、先に読み直す。読み直しても記入したセッションが開いていなければ反映せず（終了のまとめを消さない）、
    /// まとめを出している終わったセッションへの記入なら、まとめの記入の数だけを数え直す
    func reloadAfterRecordedEntries(in sessions: Set<SessionId>) async {
        if case .success(let received) = await receive({ await backend.getCurrentSession() }),
            case .session(_, _, let session, _) = received.snapshot, sessions.contains(session.id)
        {
            apply(received)
            await notifications.settle()
        }
        if case .ended(let session, _) = view, sessions.contains(session.id) { countEndedEntries(of: session.id) }
    }

    /// Watch に答える前に読み込むのを待つ長さ。WatchConnectivity の答えを待たせすぎない
    private static let loadBeforeAnsweringWatch = Duration.seconds(3)

    /// 読み込む。`limit` を過ぎたら待たずに戻る（読み込みは続き、終われば反映する）
    private func loadWithin(_ limit: Duration) async {
        let reading = Task { await load() }
        await withTaskGroup(of: Void.self) { group in
            group.addTask { await reading.value }
            group.addTask { try? await Task.sleep(for: limit) }
            await group.next()
            group.cancelAll()
        }
    }

    /// アプリが音を鳴らせなくなる前に呼ぶ（Mac は終了する前、iPhone は裏に回る前）。
    /// 通知の予約を音の鳴るものに入れ替え、入れ替え終わるまで待つ
    func handOverAlertsToNotifications() async {
        alertsHandedOver = true
        if let snapshot = loading.received?.snapshot { scheduleNotifications(for: snapshot) }
        await notifications.settle()
    }

    /// アプリがまた音を鳴らせるようになったときに呼ぶ（iPhone が前に戻ったとき）。
    /// 裏にいた間の切り替わりは通知が音で知らせたので、戻った刻みで鳴らし直さない。通知の予約は音の鳴らないものに戻す
    func takeBackAlerts() {
        watch = PhaseChangeWatch()
        alertsHandedOver = false
        if let snapshot = loading.received?.snapshot { scheduleNotifications(for: snapshot) }
    }

    /// 記録先を替えて、このモデルを使わなくなるときに呼ぶ。App Nap を止めたままにせず、
    /// 前の記録先から遅れて届いた応答を捨てる
    func release() {
        released = true
        holdActivity(during: false)
    }

    private func holdActivity(during inSession: Bool) {
        switch (inSession, activity) {
        case (true, nil):
            activity = ProcessInfo.processInfo.beginActivity(
                options: .userInitiatedAllowingIdleSystemSleep, reason: "フェーズの切り替わりを時刻どおりに知らせる")
        case (false, let held?):
            ProcessInfo.processInfo.endActivity(held)
            activity = nil
        case (true, .some), (false, nil):
            break
        }
    }

    // MARK: - 今日の集中時間とまとめの記入の数

    private func refreshDerivedCounts() {
        let view = view
        let timeZone = deviceTimeZone()
        let key = statsRefreshKey
        if key != todayFocusKey {
            todayFocusKey = key
            countingNow = serverNow
            Task {
                switch await backend.getStats(period: .today, timeZone: timeZone) {
                case .success(let report): todayFocus = .counted(completedSets: report.completedSets)
                case .failure: break
                }
            }
        }
        if case .ended(let session, _) = view, countedEndedSession != session.id {
            countedEndedSession = session.id
            endedEntries = .notYetCounted
            countEndedEntries(of: session.id)
        }
    }

    /// 終わったセッション `session` の記入を数える。数えているあいだにまた数え始めたら（遅れて届いた録音を記入にした）、
    /// 前に始めたほうの答えは捨てる（答えが入れ替わって届いても、古い数で上書きしない）
    private func countEndedEntries(of session: SessionId) {
        endedEntriesCounting += 1
        let counting = endedEntriesCounting
        Task {
            // 終わったばかりのセッションは、いちばん新しいページの先頭にある
            guard case .success(let page) = await backend.getTimeline(before: nil), counting == endedEntriesCounting,
                let ended = page.sessions.first(where: { $0.session.id == session })
            else { return }
            endedEntries = .counted(ended.entries.count)
        }
    }
}

/// 端末のタイムゾーン。読めない名前なら UTC で数える
func deviceTimeZone() -> TimeZoneName {
    TimeZoneName(TimeZone.current.identifier) ?? TimeZoneName("UTC")!
}

// UUID の文字列は必ず UUID の形なので、読めないのは実装の誤り
private func newEventId() -> SessionEventId { SessionEventId(UUID().uuidString.lowercased())! }
