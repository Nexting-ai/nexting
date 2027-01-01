import AppKit
import WebKit
import Foundation

@MainActor
final class Fixture: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    let status = NSTextField(labelWithString: "Not submitted")
    let input = NSTextField(string: "")
    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 80, y: 80, width: 420, height: 420), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Nexting background control fixture"
        input.frame = NSRect(x: 20, y: 120, width: 380, height: 28)
        input.setAccessibilityLabel("Fixture input")
        input.setAccessibilityIdentifier("fixture-input")
        let button = NSButton(title: "Submit fixture", target: self, action: #selector(submit))
        button.frame = NSRect(x: 20, y: 65, width: 160, height: 32)
        button.setAccessibilityIdentifier("fixture-submit")
        status.frame = NSRect(x: 20, y: 20, width: 380, height: 28)
        status.setAccessibilityIdentifier("fixture-result")
        window.contentView!.addSubview(input); window.contentView!.addSubview(button); window.contentView!.addSubview(status)
        let web = WKWebView(frame: NSRect(x: 20, y: 210, width: 380, height: 190))
        web.loadHTMLString("<html><head><title>Background tab fixture</title></head><body><input aria-label='Web fixture input'><button onclick=\"document.querySelector('p').textContent='Web submitted: '+document.querySelector('input').value\">Submit web fixture</button><p>Web not submitted</p></body></html>", baseURL: URL(string: "https://fixture.invalid/"))
        window.contentView!.addSubview(web)
        window.orderBack(nil) // Never activate or make this fixture key.
    }
    @objc func submit() { status.stringValue = "Submitted: " + input.stringValue }
}
@main
struct Main {
    @MainActor static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)
        let fixture = Fixture()
        app.delegate = fixture
        app.run()
    }
}
