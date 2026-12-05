import Foundation
import NanaichiDomain
import NanaichiWatchLink
import SwiftUI

/// Watch のアプリ（ADR 0031）。iPhone のアプリに同梱し、WatchConnectivity でペアの iPhone につなぐ。
/// 記録先は持たず、操作は iPhone に頼む。iPhone に届かないあいだは操作を受け付けない（録音だけはできる、Issue #74）
@main
struct NanaichiWatchApp: App {
    @State private var model: WatchModel
    @State private var recordings: RecordingModel
    @State private var alerts: AlertsModel
    @Environment(\.scenePhase) private var scenePhase

    init() {
        let link = phoneLink()
        let alerts = AlertsModel(clock: systemClock)
        _alerts = State(initialValue: alerts)
        _model = State(initialValue: WatchModel(link: link, alerts: alerts, clock: systemClock))
        _recordings = State(
            initialValue: RecordingModel(
                link: link, folder: recordingFolder(), recorder: recorder(), alerts: alerts, clock: systemClock,
                limitSeconds: recordingLimit()))
    }

    var body: some Scene {
        WindowGroup {
            WatchTimerView(model: model, recordings: recordings, alerts: alerts)
                .task { await model.run() }
                .task { await recordings.run() }
        }
        .onChange(of: scenePhase, initial: true) { _, phase in model.activeChanged(phase == .active) }
    }
}

private let systemClock: @Sendable () -> Instant = {
    Instant(milliseconds: Int64((Date().timeIntervalSince1970 * 1000).rounded(.down)))
}

private func phoneLink() -> any PhoneLink {
    #if DEBUG
        if let stub = StubPhoneLink(ProcessInfo.processInfo.environment, clock: systemClock) { return stub }
    #endif
    return WatchConnectivityPhoneLink()
}

/// 録音を置くフォルダ。XCUITest の iPhone の代わりにつなぐときは、起動ごとに別のフォルダにする（前のテストの録音を数えない）
private func recordingFolder() -> RecordingFolder {
    #if DEBUG
        if ProcessInfo.processInfo.environment["NANAICHI_WATCH_PHONE"] != nil {
            return RecordingFolder(
                directory: FileManager.default.temporaryDirectory.appending(path: "recordings-\(UUID().uuidString)"))
        }
    #endif
    return RecordingFolder(directory: URL.applicationSupportDirectory.appending(path: "Recordings"))
}

@MainActor
private func recorder() -> any Recorder {
    #if DEBUG
        let environment = ProcessInfo.processInfo.environment
        if environment["NANAICHI_WATCH_PHONE"] != nil { return StubRecorder(environment) }
    #endif
    return MicrophoneRecorder()
}

/// 録音を自動で止めて送るまでの秒数。XCUITest は `NANAICHI_WATCH_RECORDING_LIMIT` で短くして、60 秒待たずに確かめる
private func recordingLimit() -> Int {
    #if DEBUG
        if let limit = ProcessInfo.processInfo.environment["NANAICHI_WATCH_RECORDING_LIMIT"].flatMap(Int.init) {
            return limit
        }
    #endif
    return recordingLimitSeconds
}
