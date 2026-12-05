import Foundation
import Testing

@testable import NanaichiAccount

@Suite("サーバーの URL")
struct AccountServerTests {
    @Test("アカウントの画面から開くプライバシーポリシーは https://nanaichi.app/privacy")
    func privacyPolicy() {
        #expect(AccountServer.privacyPolicyURL.absoluteString == "https://nanaichi.app/privacy")
    }

    @Test("アカウントの画面から開く利用規約は https://nanaichi.app/terms")
    func terms() {
        #expect(AccountServer.termsURL.absoluteString == "https://nanaichi.app/terms")
    }
}
