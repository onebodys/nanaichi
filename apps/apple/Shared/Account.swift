import AuthenticationServices
import NanaichiAccount
import NanaichiDomain
import NanaichiPresentation

#if os(macOS)
    import AppKit
#else
    import UIKit
#endif

/// ログインしているときの記録先（GLOSSARY の「アカウント」）と、その後始末
struct SignedIn {
    let backend: any Backend
    /// タスクと ToDo の設定。アカウントの記録先にだけある（ADR 0026）
    let tasks: any TaskBackend
    let user: @Sendable () async -> Result<AccountUser, BackendError>
    /// この端末の記録の束をアカウントへ取り込む（ADR 0020）
    let sendImportBatch: @Sendable (ImportBatch) async -> Result<ImportReceipt, ImportCallError>
    /// ログアウトする。サーバーのセッションを消し（届かなくても）、手元のトークンを消し、同期を閉じる
    let signOut: @Sendable () async -> Void
    /// ログインが切れていた。手元のトークンを消し、同期を閉じる
    let forget: @Sendable () async -> Void
    /// アカウントを削除する（GLOSSARY「アカウントの削除」、ADR 0037）。消せたらログアウトと同じく手元のトークンを消し、
    /// 同期を閉じる。消せなければトークンを残し、もう一度消せる
    let deleteAccount: @Sendable () async -> Result<Void, BackendError>
}

/// 起動したときに、置いてあるトークンから記録先を決めた結果
enum RestoredAccount {
    case signedOut
    case signedIn(SignedIn)
    /// トークンの置き場所を読めなかった。画面に出す文言
    case unreadable(String)
}

/// ログインを試した結果
enum SignInResult {
    case signedIn(SignedIn)
    /// ログインの画面を閉じた。何も出さない
    case cancelled
    /// 画面に出す文言
    case failed(String)
}

/// ログインとトークンの置き場所。リリースのビルドは Google か Apple のログインと Keychain を使う。
/// `onExpired` は、その記録先でログインが切れていた（401）ときに呼ばれる。何回呼ばれてもよい
struct AccountGateway {
    let restore: (_ onExpired: @escaping @Sendable () -> Void) -> RestoredAccount
    let signIn: @MainActor (_ provider: SignInProvider, _ onExpired: @escaping @Sendable () -> Void) async -> SignInResult
}

extension AccountGateway {
    /// Keychain の項目の名前（ADR 0029 の「アプリはトークンを Keychain に置く」）
    #if os(macOS)
        static let keychainService = "app.nanaichi.mac"
    #else
        static let keychainService = "app.nanaichi.ios"
    #endif

    /// 本番のサーバーにログインし、トークンを `tokens` に置く。
    /// 記録先の時計のずれは、画面と同じ時計 `clock` で測る。`device` は文言でこの端末を呼ぶ名前
    static func live(clock: AppClock, tokens: any TokenStore, device: ThisDevice) -> AccountGateway {
        let nativeSignIn = NativeSignIn()

        @Sendable func signedIn(_ token: SessionToken, onExpired: @escaping @Sendable () -> Void) -> SignedIn {
            let backend = AccountBackend(token: token, clock: clock.now, onSignedOut: onExpired)
            return SignedIn(
                backend: backend,
                tasks: backend,
                user: { await backend.getMe() },
                sendImportBatch: { await backend.sendImportBatch($0) },
                signOut: {
                    // 届かなくてもトークンは 7 日で切れるので、結果にかかわらず手元のトークンを消す（ADR 0029）。
                    // 送る前に消す。送っている間にログインが切れて、もう一度ログインしたときのトークンを、あとから消さない
                    try? tokens.delete()
                    _ = await nativeSignIn.signOut(token)
                    await backend.close()
                },
                forget: {
                    // 待っている間にもう一度ログインしたときのトークンは消さない
                    if (try? tokens.load()) == token { try? tokens.delete() }
                    await backend.close()
                },
                deleteAccount: {
                    let result = await backend.deleteAccount()
                    if case .success = result {
                        // 待っている間にログインが切れて、もう一度ログインしたときのトークンは消さない
                        if (try? tokens.load()) == token { try? tokens.delete() }
                        await backend.close()
                    }
                    return result
                })
        }

        return AccountGateway(
            restore: { onExpired in
                do {
                    return try tokens.load().map { .signedIn(signedIn($0, onExpired: onExpired)) } ?? .signedOut
                } catch {
                    return .unreadable("ログインの情報を Keychain から読めなかったので、\(device.name) の記録で開きました。")
                }
            },
            signIn: { provider, onExpired in
                // ログインを始めるたびに作り直す。INVALID_GRANT のあとも、同じコードで引き換え直さずここからやり直す
                let pkce = PKCE.random()
                switch await WebAuthentication().open(nativeSignIn.startURL(pkce, provider: provider)) {
                case .cancelled: return .cancelled
                case .unavailable: return .failed("ログインの画面を開けませんでした。")
                case .returned(let url):
                    switch NativeSignIn.callback(url) {
                    case .code(let code):
                        switch await nativeSignIn.exchange(code, pkce: pkce) {
                        case .success(let token):
                            do {
                                try tokens.save(token)
                            } catch {
                                // 置けなければ次に開いたときにログインしていないので、サーバーのセッションも残さない
                                _ = await nativeSignIn.signOut(token)
                                return .failed("ログインの情報を Keychain に保存できませんでした。")
                            }
                            return .signedIn(signedIn(token, onExpired: onExpired))
                        case .failure(let error): return .failed(exchangeFailureMessageOf(error))
                        }
                    case .failed(.emailNotAllowed): return .failed("このメールアドレスでは登録できません。")
                    case .failed(.signInFailed), nil: return .failed("ログインできませんでした。")
                    }
                }
            })
    }
}

/// コードをトークンに引き換えられなかったときの文言
private func exchangeFailureMessageOf(_ error: BackendError) -> String {
    switch error {
    case .unreachable: "通信できませんでした。もう一度お試しください。"
    case .rejected(.invalidGrant): "ログインの期限が切れました。もう一度ログインしてください。"
    case .rejected(.rateLimited): "ログインを続けて試しすぎました。1分ほど待ってからお試しください。"
    case .rejected, .storageFailed, .broken: "ログインできませんでした。"
    }
}

/// ブラウザを開いた結果
private enum WebAuthenticationResult {
    case returned(URL)
    case cancelled
    case unavailable
}

/// `ASWebAuthenticationSession` で、ログインの入口を開き、`nanaichi://` に戻るのを待つ（ADR 0029）。
/// Safari とは cookie を分け、ログインの流れで作ったセッションを Safari に残さない
@MainActor
private final class WebAuthentication: NSObject, ASWebAuthenticationPresentationContextProviding {
    /// 開いている間は持っておく（離すとログインの画面が閉じる）
    private var session: ASWebAuthenticationSession?

    func open(_ url: URL) async -> WebAuthenticationResult {
        await withCheckedContinuation { continuation in
            let session = ASWebAuthenticationSession(
                url: url, callback: .customScheme(NativeSignIn.callbackScheme)
            ) { @Sendable callback, error in
                // macOS はこの完了の処理をメインスレッドの外で呼ぶ（iOS でも決まっていない）。@Sendable を外すと、Swift 6 は
                // @MainActor の中で書いたこのクロージャをメインスレッドのものとみなし、呼ばれた瞬間に落ちる
                if let callback {
                    continuation.resume(returning: .returned(callback))
                } else if let error = error as? ASWebAuthenticationSessionError, error.code == .canceledLogin {
                    continuation.resume(returning: .cancelled)
                } else {
                    continuation.resume(returning: .unavailable)
                }
            }
            session.presentationContextProvider = self
            session.prefersEphemeralWebBrowserSession = true
            self.session = session
            // 始められなかったときは完了の処理が呼ばれない
            if !session.start() { continuation.resume(returning: .unavailable) }
        }
    }

    nonisolated func presentationAnchor(for _: ASWebAuthenticationSession) -> ASPresentationAnchor {
        MainActor.assumeIsolated {
            #if os(macOS)
                NSApp.keyWindow ?? NSApp.mainWindow ?? ASPresentationAnchor()
            #else
                let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
                if let window = scenes.flatMap(\.windows).first(where: \.isKeyWindow) { return window }
                // ログインのボタンを押せたなら、画面（シーン）はある
                guard let scene = scenes.first else { preconditionFailure("ログインの画面を重ねる画面がない") }
                return ASPresentationAnchor(windowScene: scene)
            #endif
        }
    }
}
