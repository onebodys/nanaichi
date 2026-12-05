import Foundation
import NanaichiDomain
import NanaichiPresentation
import Observation

/// Watch に重ねて出す知らせ（操作の失敗・断られた録音・マイクの許可）を、1つずつ出す（`WatchAlerts`、Issue #74）。
/// 操作の失敗（`WatchModel`）も録音の知らせ（`RecordingModel`）もここに届け、画面は1つの知らせとして出す
@Observable
@MainActor
final class AlertsModel {
    private(set) var alerts = WatchAlerts()
    @ObservationIgnored private let clock: @Sendable () -> Instant
    /// 閉じてから間をおいて次の知らせを出すのを待っている
    @ObservationIgnored private var advancing: Task<Void, Never>?

    init(clock: @escaping @Sendable () -> Instant) {
        self.clock = clock
    }

    /// 出している知らせ
    var shown: String? { alerts.shown }

    func arrive(_ text: String) {
        alerts.arrive(text, now: clock())
        scheduleAdvance()
    }

    /// 出している知らせを読んだ
    func dismiss() {
        alerts.dismiss(now: clock())
        scheduleAdvance()
    }

    /// 待っている知らせがあれば、出せるようになる時刻に出す
    private func scheduleAdvance() {
        guard let at = alerts.nextAdvance(now: clock()) else { return }
        advancing?.cancel()
        let wait = Duration.milliseconds(at.milliseconds - clock().milliseconds)
        advancing = Task {
            try? await Task.sleep(for: wait)
            guard !Task.isCancelled else { return }
            alerts.advance(now: clock())
            scheduleAdvance()
        }
    }
}
