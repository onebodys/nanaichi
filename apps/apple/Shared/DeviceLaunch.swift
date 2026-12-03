import Foundation
import NanaichiDevice
import NanaichiDomain
import UserNotifications

/// アプリと記録先が読む時計。通知の予約のために、ドメインの時刻を実際の時計の時刻に戻せる
struct AppClock: Sendable {
    let now: @Sendable () -> Instant
    /// ドメインの時刻 `instant` に当たる、実際の時計の時刻
    let wallDate: @Sendable (Instant) -> Date

    static let system = AppClock(
        now: DeviceBackend.systemClock,
        wallDate: { Date(timeIntervalSince1970: Double($0.milliseconds) / 1000) })
}

/// この端末の記録先を開くときの時計と記録のファイル。Mac と iPhone で同じ決め方をする。
/// リリースのビルドでは、いつも実際の時計とアプリのコンテナの記録を使う
struct DeviceLaunch {
    let clock: AppClock
    let database: DeviceDatabaseLocation

    static var standard: DeviceLaunch {
        DeviceLaunch(clock: .system, database: .file(databaseURL(named: "device.sqlite")))
    }

    /// アプリのコンテナの Application Support にある記録のファイル（Mac ではサンドボックスの中）
    static func databaseURL(named name: String) -> URL {
        let directory = URL.applicationSupportDirectory.appending(path: "nanaichi", directoryHint: .isDirectory)
        // 作れなければ、記録先が開くときに保存の失敗として画面に出る
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory.appending(path: name)
    }
}

#if DEBUG
    /// XCUITest が1ラウンドを数秒で進め、ほかの記録と混ざらない記録で動かすための起動のしかた。
    /// デバッグのビルドにだけある（リリースのビルドは環境変数を読まない）
    ///
    /// - `NANAICHI_TIME_SCALE`: 時計を何倍の速さで進めるか
    /// - `NANAICHI_TIME_ORIGIN`: 速さを変える起点（UNIX エポックからのミリ秒）。開き直しても時刻が続くよう、
    ///   テストが同じ値を渡す。なければ起動した時刻
    /// - `NANAICHI_DATABASE`: 記録のファイル名（Application Support/nanaichi の中）。`:memory:` なら残さない
    /// - `NANAICHI_RESET_DATABASE`: `1` なら、開く前にそのファイルを消し、通知センターに残った前の通知も消す
    /// - `NANAICHI_RESET_DEFAULTS`: `1` なら、端末ごとの設定（知らせ方・テーマ・送信キー・つけたままのタグ）を初期に戻す
    /// - `NANAICHI_MANUAL_ADVANCE`: 手動にするフェーズの切り替わり（`JournalToFocus` などをカンマで区切る）。
    ///   ほかは自動。iPhone の XCUITest が、短いフェーズの終わりと操作の速さを競わずに切り替え待ちで止めるため
    /// - `NANAICHI_FAIL_JOURNAL_WRITES`: はじめの何回のジャーナル記入を送れなかったことにするか
    ///   （`DebugFailingJournalWrites`）
    extension DeviceLaunch {
        /// 環境変数から起動のしかたを読む。時計の速さも記録のファイル名もなく、`requested` でもなければ nil
        /// （ふつうに起動する）。`requested` は、ほかの理由（サーバーの代わりのアカウント）でテスト用に起動するとき
        static func debug(_ environment: [String: String], requested: Bool = false) -> DeviceLaunch? {
            let scale = environment["NANAICHI_TIME_SCALE"].flatMap(Double.init)
            let name = environment["NANAICHI_DATABASE"]
            guard scale != nil || name != nil || requested else { return nil }

            let clock =
                scale.map { scale in
                    let origin = environment["NANAICHI_TIME_ORIGIN"].flatMap(Int64.init).map(Instant.init(milliseconds:))
                    return AppClock.scaled(by: scale, from: origin ?? AppClock.system.now())
                } ?? .system
            let database: DeviceDatabaseLocation =
                switch name {
                case ":memory:": .inMemory
                case let name?: .file(databaseURL(named: name))
                case nil: .file(databaseURL(named: "device.sqlite"))
                }
            if environment["NANAICHI_RESET_DEFAULTS"] == "1", let domain = Bundle.main.bundleIdentifier {
                UserDefaults.standard.removePersistentDomain(forName: domain)
            }
            if environment["NANAICHI_RESET_DATABASE"] == "1" {
                // 前の実行で届いた通知を、今回の通知と取り違えないようにする
                UNUserNotificationCenter.current().removeAllDeliveredNotifications()
                if case .file(let url) = database {
                    for suffix in ["", "-wal", "-shm"] {
                        try? FileManager.default.removeItem(at: URL(filePath: url.path + suffix))
                    }
                }
            }
            return DeviceLaunch(clock: clock, database: database)
        }
    }

    extension ProcessInfo {
        /// 起動のしかた（上の `NANAICHI_*`）。XCUITest は環境変数で渡し、iPhone の e2e（`apps/apple/e2e`）は起動の引数で
        /// `-NANAICHI_TIME_SCALE 8` の形に渡す（e2e がアプリを開く agent-device は引数しか渡せない）。両方を重ね、引数を優先する
        var debugLaunchEnvironment: [String: String] {
            var values = environment
            // 名前と値の組を読んだら2つ進める（値が `-NANAICHI_` で始まっても、次の名前として読まない）。値のない名前は読まない
            var index = arguments.startIndex
            while index < arguments.endIndex {
                let name = arguments[index]
                let next = arguments.index(after: index)
                if name.hasPrefix("-NANAICHI_"), next < arguments.endIndex {
                    values[String(name.dropFirst())] = arguments[next]
                    index = arguments.index(after: next)
                } else {
                    index = next
                }
            }
            return values
        }
    }

    /// `NANAICHI_MANUAL_ADVANCE` があれば、記録先のフェーズの進め方をそれに替える。画面を動かし始める前に呼ぶ
    func applyDebugAdvanceMode(_ environment: [String: String], to backend: any Backend) async {
        guard let names = environment["NANAICHI_MANUAL_ADVANCE"] else { return }
        let manual = Set(names.split(separator: ",").compactMap { PhaseTransition(rawValue: String($0)) })
        var mode = AdvanceMode.allAuto
        for transition in manual { mode[transition] = .manual }
        _ = await backend.changeAdvanceMode(mode)
    }

    extension AppClock {
        /// `origin` から `scale` 倍の速さで進む時計
        static func scaled(by scale: Double, from origin: Instant) -> AppClock {
            AppClock(
                now: {
                    let real = AppClock.system.now()
                    return origin.adding(milliseconds: Int64(Double(real.milliseconds(since: origin)) * scale))
                },
                wallDate: { instant in
                    AppClock.system.wallDate(
                        origin.adding(milliseconds: Int64(Double(instant.milliseconds(since: origin)) / scale)))
                })
        }
    }
#endif
