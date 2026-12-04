import NanaichiAccount
import SwiftUI

/// アカウント（GLOSSARY の「記録先」）の欄。ログインしていなければこの端末の記録先で動き、ログインすると
/// アカウントの記録先に替わってほかの端末と同期する（Web の settings-screen.tsx の AccountSection）。
/// Mac は設定のアカウントのタブに、iPhone はアカウントの画面に置く
struct AccountSection<Services: RecordStoreServices>: View {
    let model: RecordStoreModel<Services>
    /// アカウントの削除の確かめを出している（iPhone だけ）
    @State private var confirmingDeletion = false

    private var device: String { model.thisDevice.name }

    var body: some View {
        section
            // アカウントの削除は iPhone だけに置く。Mac は凍結中（ADR 0035）
            #if !os(macOS)
                .alert("アカウントを削除しますか？", isPresented: $confirmingDeletion) {
                    Button("削除する", role: .destructive) { Task { await model.deleteAccount() } }
                    Button("キャンセル", role: .cancel) {}
                } message: {
                    Text(
                        "このアカウントのタイマーの記録・ジャーナル・タスク・設定がすべて消え、元に戻せません。MCP の連携の許可も消えます。ほかの端末でもログアウトします。この端末の、ログインしていないときの記録はそのまま残ります。"
                    )
                }
            #endif
    }

    private var section: some View {
        Section {
            switch model.account {
            case .signedOut:
                signedOut
            case .signingIn(let provider):
                LabeledContent {
                    ProgressView().controlSize(.small)
                } label: {
                    Text("ログインしています")
                    switch provider {
                    case .apple: Text("ブラウザの画面で Apple アカウントでサインインしてください。")
                    case .google: Text("ブラウザの画面で Google のアカウントを選んでください。")
                    }
                }
            case .signedIn(let user):
                LabeledContent {
                    Button("ログアウト") { Task { await model.signOut() } }
                        .accessibilityIdentifier("account.signOut")
                } label: {
                    switch user {
                    case .loading, .loadFailed: Text("ログインしています")
                    case .loaded(let user):
                        Text(user.name)
                        Text(user.email.unwrap())
                            .accessibilityIdentifier("account.email")
                    }
                    Text("記録はアカウントに保存され、他の端末と同期します。")
                }
                #if !os(macOS)
                    // 記録とすべての端末のログインを消す（GLOSSARY「アカウントの削除」、ADR 0037）。確かめは1回だけ
                    Button("アカウントを削除", role: .destructive) { confirmingDeletion = true }
                        // 取り込みの途中で消すと、アカウントへ移してこの端末から消した記録まで消える
                        .disabled(model.importer?.isRunning == true)
                        .accessibilityIdentifier("account.delete")
                #endif
            case .deletingAccount:
                LabeledContent {
                    ProgressView().controlSize(.small)
                } label: {
                    Text("アカウントを削除しています")
                }
            case .signingOut:
                LabeledContent {
                    ProgressView().controlSize(.small)
                } label: {
                    Text("ログアウトしています")
                }
            }
            if let message = model.accountMessage {
                Text(message)
                    .foregroundStyle(.red)
                    .accessibilityIdentifier("account.message")
            }
        } header: {
            Text("アカウント")
        } footer: {
            Text("\(device) の記録は、取り込むまでログインしても消えずに残ります。ログアウトすると、また使えます。")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }

    /// ログインのボタン。Mac は凍結中なので、Google にログインする「ログインして同期」のまま変えない（Issue #140）。
    /// iPhone は Apple と Google を選べる（ADR 0036）
    @ViewBuilder private var signedOut: some View {
        #if os(macOS)
            LabeledContent {
                Button("ログインして同期") { Task { await model.signIn(.google) } }
                    .accessibilityIdentifier("account.signIn")
            } label: {
                Text("ログインしていません")
                Text("記録は\(device) に保存されています。ログインすると、他の端末とも同期できます。")
            }
        #else
            VStack(alignment: .leading, spacing: 2) {
                Text("ログインしていません")
                Text("記録は\(device) に保存されています。ログインすると、他の端末とも同期できます。")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
            // Form の1行に Button を2つ並べると行タップと競合しうるので、ボタンごとに行を分ける。
            // 2つのボタンは同じ形（SignInButtonStyle）にし、あいだの余白は行の上下の余白を詰めて、ほかの行より広くしない（Issue #159）
            SignInWithAppleButton { Task { await model.signIn(.apple) } }
                .accessibilityIdentifier("account.signIn.apple")
                .listRowSeparator(.hidden, edges: .bottom)
                .listRowInsets(.bottom, 4)
            Button("Google でログイン") { Task { await model.signIn(.google) } }
                .buttonStyle(SignInButtonStyle(foreground: .accentColor, background: Color(uiColor: .tertiarySystemFill)))
                // UI テストはこれまでの「ログインして同期」と同じ名前で、ログインのボタンを押す
                .accessibilityIdentifier("account.signIn")
                .listRowSeparator(.hidden, edges: .top)
                .listRowInsets(.top, 4)
        #endif
    }
}

#if !os(macOS)
    /// 「Appleでサインイン」のボタン。純正の `ASAuthorizationAppleIDButton` は使わず、Google と同じく
    /// ブラウザの画面（`ASWebAuthenticationSession`）で Apple のログインを開く（ADR 0036）。
    /// 見た目は Sign in with Apple のボタンの指針（Human Interface Guidelines）に合わせる。黒地に白（ダークでは白地に黒）、
    /// ロゴと文言は同じ色、文言は Apple が決めた日本語、高さは 44pt 以上、ほかのログインのボタンより目立たなくしない
    private struct SignInWithAppleButton: View {
        let action: () -> Void
        @Environment(\.colorScheme) private var colorScheme

        var body: some View {
            let dark = colorScheme == .dark
            Button(action: action) {
                Label("Appleでサインイン", systemImage: "apple.logo")
            }
            .buttonStyle(SignInButtonStyle(foreground: dark ? .black : .white, background: dark ? .white : .black))
        }
    }

    /// ログインのボタンの形。Apple と Google のボタンの高さ・幅・角の丸みを、ここだけで決めてそろえる（Issue #159）。
    /// 標準の `.bordered` は文言のまわりに余白を足すので、Apple のボタンより縦に大きくなる。色だけをボタンごとに選ぶ
    private struct SignInButtonStyle: ButtonStyle {
        let foreground: Color
        let background: Color

        func makeBody(configuration: Configuration) -> some View {
            configuration.label
                .font(.body.weight(.semibold))
                .frame(maxWidth: .infinity, minHeight: 44)
                .foregroundStyle(foreground)
                .background(background, in: .rect(cornerRadius: 10))
                .contentShape(.rect(cornerRadius: 10))
                .opacity(configuration.isPressed ? 0.7 : 1)
        }
    }
#endif
