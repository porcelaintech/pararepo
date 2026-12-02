import AppKit
import Sparkle
import WebKit

// Compiled only in isolated updater test builds. The SwiftUI/AppKit product
// uses Sparkle's normal presentation and requires a user's approval.
@MainActor
final class UpdateTestDriver: NSObject, SPUUserDriver {
    func show(_ request: SPUUpdatePermissionRequest, reply: @escaping (SUUpdatePermissionResponse) -> Void) {
        reply(SUUpdatePermissionResponse(automaticUpdateChecks: false, sendSystemProfile: false))
    }
    func showUserInitiatedUpdateCheck(cancellation: @escaping () -> Void) { print("Sparkle check") }
    func showUpdateFound(with appcastItem: SUAppcastItem, state: SPUUserUpdateState,
                         reply: @escaping (SPUUserUpdateChoice) -> Void) {
        print("Sparkle found build \(appcastItem.versionString)")
        reply(.install)
    }
    func showUpdateReleaseNotes(with downloadData: SPUDownloadData) {}
    func showUpdateReleaseNotesFailedToDownloadWithError(_ error: any Error) {}
    func showUpdateNotFoundWithError(_ error: any Error, acknowledgement: @escaping () -> Void) {
        showUpdaterError(error, acknowledgement: acknowledgement)
    }
    func showUpdaterError(_ error: any Error, acknowledgement: @escaping () -> Void) {
        acknowledgement()
        FileHandle.standardError.write(Data(("Sparkle error: " + String(describing: error) + "\n").utf8))
        NSApp.terminate(nil)
    }
    func showDownloadInitiated(cancellation: @escaping () -> Void) {}
    func showDownloadDidReceiveExpectedContentLength(_ expectedContentLength: UInt64) {}
    func showDownloadDidReceiveData(ofLength length: UInt64) {}
    func showDownloadDidStartExtractingUpdate() {}
    func showExtractionReceivedProgress(_ progress: Double) {}
    func showReady(toInstallAndRelaunch reply: @escaping (SPUUserUpdateChoice) -> Void) { reply(.install) }
    func showInstallingUpdate(withApplicationTerminated applicationTerminated: Bool,
                              retryTerminatingApplication: @escaping () -> Void) {}
    func showUpdateInstalledAndRelaunched(_ relaunched: Bool, acknowledgement: @escaping () -> Void) {
        acknowledgement()
    }
    func dismissUpdateInstallation() {}

    static func testButton(in webView: WKWebView) async throws {
        let deadline = Date().addingTimeInterval(15)
        while Date() < deadline {
            let result = try await webView.evaluateJavaScript("""
                (() => {
                  const button = document.querySelector('.desktop-update-button');
                  if (!button) return null;
                  const rect = button.getBoundingClientRect(), css = getComputedStyle(button);
                  if (rect.left !== 16 || innerHeight - rect.bottom !== 16
                      || rect.width !== rect.height || css.borderRadius !== '50%'
                      || css.backgroundColor !== 'rgb(23, 92, 211)') throw Error('Incorrect update button');
                  const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
                  if (!button.contains(hit)) throw Error('Update button is obscured');
                  button.click();
                  return button.getAttribute('aria-label');
                })()
                """)
            if let name = result as? String {
                print("Clicked WebKit update button: \(name)")
                return
            }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        throw NSError(domain: "Pararepo.UpdateTest", code: 1,
                      userInfo: [NSLocalizedDescriptionKey: "Update button failed to render"])
    }
}
