/// iPhone のホームに重ねるシート（Issue #121）
public enum HomeSheet: Hashable, Sendable {
    /// アカウントの画面
    case account
    /// ジャーナル記入のシート
    case journal
    /// ログインした直後の、この端末の記録を取り込むかの確かめ
    case importPrompt
}

/// シートを出すかどうかを決めるときの様子
public struct HomeSheetContext<JournalPhase: Hashable & Sendable>: Hashable, Sendable {
    /// いまのジャーナルのフェーズ。ジャーナルのフェーズでなければ nil
    public let journalPhase: JournalPhase?
    /// アプリが前にいる
    public let isActive: Bool
    /// 取り込むかの確かめが残っている
    public let importDue: Bool
    /// ログインが切れた知らせ（アラート）を出している
    public let alerting: Bool

    public init(journalPhase: JournalPhase?, isActive: Bool, importDue: Bool, alerting: Bool) {
        self.journalPhase = journalPhase
        self.isActive = isActive
        self.importDue = importDue
        self.alerting = alerting
    }
}

/// iPhone のホームに重ねるシートの出し分け（Issue #121）。
///
/// シートは1つずつしか出せない。閉じていく途中に次のシートを出すと出せずに残ることがあるので、閉じ終える（`dismissed`）
/// までは次を出さず、人が頼んだシートは待たせる。閉じ終えたら、待たせたシート、取り込むかの確かめ、ジャーナルのフェーズに
/// 入って開く記入のシートの順に1枚だけ出す。記入のシートを自動で開くのは同じジャーナルのフェーズで1回だけで、
/// アプリが前にいないあいだと、ログインが切れた知らせを出しているあいだは待つ
public struct HomeSheets<JournalPhase: Hashable & Sendable>: Sendable {
    public enum Slot: Hashable, Sendable {
        case empty
        case showing(HomeSheet)
        /// 閉じ始めてから閉じ終えるまで。`next` は閉じ終えるのを待っている、人が頼んだシート
        case closing(HomeSheet, next: HomeSheet?)
    }

    public private(set) var slot: Slot = .empty
    /// 記入のシートを最後に自動で開いた（人が開いていた）ジャーナルのフェーズ。同じフェーズの間は、閉じても開き直さない
    private var autoOpenedJournal: JournalPhase?

    public init() {}

    /// 画面に出すシート。閉じている途中は出さない
    public var shown: HomeSheet? {
        switch slot {
        case .showing(let sheet): sheet
        case .empty, .closing: nil
        }
    }

    /// シートを出しておらず、閉じている途中でもない（ログインが切れた知らせを出してよい）
    public var isClear: Bool { slot == .empty }

    /// 人がシートを頼んだ（アカウントのボタン・鉛筆のボタン）。何も出していなければすぐ出し、閉じている途中なら待たせる
    public mutating func request(_ sheet: HomeSheet, _ context: HomeSheetContext<JournalPhase>) {
        switch slot {
        case .empty: slot = .showing(sheet)
        case .showing: return
        case .closing(let closing, _): slot = .closing(closing, next: sheet)
        }
        refresh(context)
    }

    /// 出しているシートを閉じ始めた（下にはらった、閉じるボタン、記録先が替わった）。閉じ始めたシートを返す
    @discardableResult
    public mutating func close() -> HomeSheet? {
        guard case .showing(let sheet) = slot else { return nil }
        slot = .closing(sheet, next: nil)
        return sheet
    }

    /// 記録先が替わった。前の記録先の記入と取り込みのシートを閉じ、待たせていれば出さない
    /// （アカウントの画面は記録先によらないので閉じない）
    public mutating func recordStoreChanged() {
        switch slot {
        case .showing(.journal), .showing(.importPrompt): close()
        case .closing(let closing, next: .journal), .closing(let closing, next: .importPrompt):
            slot = .closing(closing, next: nil)
        case .empty, .showing(.account), .closing(_, next: .account), .closing(_, next: nil): break
        }
    }

    /// 閉じ終えた。待たせたシートか、出すべきシートがあれば出す
    public mutating func dismissed(_ context: HomeSheetContext<JournalPhase>) {
        switch slot {
        case .closing(_, next: let next?): slot = .showing(next)
        // 閉じ始めを知らずに閉じた（`.showing`）ときも、もう出していない
        case .closing(_, next: nil), .showing, .empty: slot = .empty
        }
        refresh(context)
    }

    /// 様子が変わった（ジャーナルのフェーズ、前に戻った、取り込むかの確かめ、知らせ）。何も出していなければ、出すべきシートを出す
    public mutating func refresh(_ context: HomeSheetContext<JournalPhase>) {
        switch slot {
        case .showing(.importPrompt) where !context.importDue:
            // 取り込むかの確かめに答えた（あとで・閉じる・取り込み終えた）
            close()
        case .showing(.journal):
            // 人が開いている記入のシートの間にジャーナルに入ったら、閉じたあとに開き直さない。
            // 閉じている途中に入ったフェーズは見ていないので、閉じ終えてから開く
            if let phase = context.journalPhase { autoOpenedJournal = phase }
        case .showing, .closing:
            break
        case .empty:
            guard !context.alerting else { return }
            if context.importDue {
                slot = .showing(.importPrompt)
            } else if let phase = context.journalPhase, phase != autoOpenedJournal, context.isActive {
                autoOpenedJournal = phase
                slot = .showing(.journal)
            }
        }
    }
}
