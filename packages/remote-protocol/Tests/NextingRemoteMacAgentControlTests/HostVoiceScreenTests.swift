import Foundation
import XCTest
@testable import NextingRemoteMac

final class HostVoiceElementsTests: XCTestCase {
    let display = HostDisplayGeometry(id: "1", framePoints: .init(x: 0, y: 0, width: 1440, height: 900), pixelWidth: 2880, pixelHeight: 1800)
    let box = HostRect(x: 100, y: 200, width: 80, height: 24)

    func raw(_ role: String, subrole: String = "", inTabGroup: Bool = false, hasPress: Bool = false) -> HostVoiceRawElement {
        .init(role: role, subrole: subrole, frame: box, inTabGroup: inTabGroup, hasPress: hasPress)
    }

    func testRolesDropThePrefixAndRefineBySubrole() {
        XCTAssertEqual(HostVoiceElements.role(raw("AXButton")), "Button")
        XCTAssertEqual(HostVoiceElements.role(raw("AXPopUpButton")), "PopUpButton")
        XCTAssertEqual(HostVoiceElements.role(raw("AXMenuBarItem")), "MenuBarItem")
        XCTAssertEqual(HostVoiceElements.role(raw("AXDisclosureTriangle")), "DisclosureTriangle")
        XCTAssertEqual(HostVoiceElements.role(raw("AXTextField", subrole: "AXSearchField")), "SearchField")
        XCTAssertEqual(HostVoiceElements.role(raw("AXTextField", subrole: "AXSecureTextField")), "SecureTextField")
        XCTAssertEqual(HostVoiceElements.role(raw("AXCheckBox", subrole: "AXSwitch")), "Switch")
        XCTAssertEqual(HostVoiceElements.role(raw("AXRadioButton", inTabGroup: true)), "Tab")
        XCTAssertEqual(HostVoiceElements.role(raw("AXRadioButton", subrole: "AXTabButton")), "Tab")
        XCTAssertEqual(HostVoiceElements.role(raw("AXRadioButton")), "RadioButton")
        XCTAssertEqual(HostVoiceElements.role(raw("AXRow", hasPress: true)), "Row")
        XCTAssertNil(HostVoiceElements.role(raw("AXCell")))
        XCTAssertNil(HostVoiceElements.role(raw("AXStaticText")))
        XCTAssertNil(HostVoiceElements.role(raw("AXGroup")))
        XCTAssertNil(HostVoiceElements.role(raw("AXWindow")))
    }

    func testLabelPrefersNamesAndNeverReadsAnInput() {
        var button = raw("AXButton")
        button.value = "Docs"
        XCTAssertEqual(HostVoiceElements.label(button), "Docs")
        button.help = "Opens the docs"
        XCTAssertEqual(HostVoiceElements.label(button), "Opens the docs")
        button.placeholder = "p"
        button.description = " export \u{0007}\n  as\tPDF "
        XCTAssertEqual(HostVoiceElements.label(button), "export as PDF")
        button.title = String(repeating: "长", count: 80)
        XCTAssertEqual(HostVoiceElements.label(button), String(repeating: "长", count: 60))

        var field = raw("AXTextField")
        field.value = "what the person typed"
        XCTAssertEqual(HostVoiceElements.label(field), "")
        field.placeholder = "Search"
        XCTAssertEqual(HostVoiceElements.label(field), "Search")

        var long = raw("AXLink")
        long.value = String(repeating: "x", count: 61)
        XCTAssertEqual(HostVoiceElements.label(long), "")

        var secret = raw("AXTextField", subrole: "AXSecureTextField")
        secret.title = "Password"
        secret.value = "hunter2"
        XCTAssertEqual(HostVoiceElements.label(secret), "")
        var protected = raw("AXButton")
        protected.protected = true
        protected.title = "Hidden"
        XCTAssertEqual(HostVoiceElements.label(protected), "")
    }

    func testProjectionScalesClipsAndFilters() {
        // A second display to the left, pictured at half its point size.
        let left = HostDisplayGeometry(id: "2", framePoints: .init(x: -1000, y: 100, width: 1000, height: 600), pixelWidth: 2000, pixelHeight: 1200)
        func button(_ title: String, _ frame: HostRect, enabled: Bool = true, focused: Bool = false) -> HostVoiceRawElement {
            .init(role: "AXButton", title: title, frame: frame, enabled: enabled, focused: focused)
        }
        let elements = HostVoiceElements.project(
            [
                button("inside", .init(x: -900, y: 200, width: 100, height: 40), focused: true),
                button("clipped", .init(x: -1040, y: 660, width: 80, height: 80)),
                button("other display", .init(x: 10, y: 200, width: 100, height: 40)),
                button("empty", .init(x: -500, y: 300, width: 0, height: 20)),
                button("disabled", .init(x: -500, y: 300, width: 50, height: 20), enabled: false),
                button("under the bar", .init(x: -600, y: 100, width: 40, height: 20)),
                .init(role: "AXStaticText", title: "text", frame: .init(x: -500, y: 300, width: 50, height: 20)),
            ],
            display: left, pointsPerPixel: 2, width: 500, height: 300,
            blocked: [.init(x: 190, y: 0, width: 40, height: 24)])
        XCTAssertEqual(elements.map(\.label), ["inside", "clipped"])
        XCTAssertEqual(elements[0], HostVoiceElement(role: "Button", label: "inside", x: 50, y: 50, width: 50, height: 20, focused: true))
        XCTAssertEqual(elements[1], HostVoiceElement(role: "Button", label: "clipped", x: 0, y: 280, width: 20, height: 20, focused: false))
        XCTAssertNil(elements[1].object["focused"])
        XCTAssertEqual(elements[0].object["focused"] as? Bool, true)
        XCTAssertTrue(HostVoiceElements.project([button("a", box)], display: display, pointsPerPixel: 0, width: 10, height: 10, blocked: []).isEmpty)
    }

    func testProjectionStopsAtTheElementLimit() {
        let many = (0..<300).map { index in
            HostVoiceRawElement(role: "AXButton", title: "b\(index)", frame: .init(x: Double(index), y: 10, width: 20, height: 20))
        }
        let elements = HostVoiceElements.project(many, display: display, pointsPerPixel: 1, width: 1440, height: 900, blocked: [])
        XCTAssertEqual(elements.count, 120)
        XCTAssertEqual(elements.last?.label, "b119")
    }
}

final class HostVoiceAppsTests: XCTestCase {
    func app(_ bundleId: String, _ names: [String], _ path: String? = nil) -> HostVoiceAppEntry {
        .init(bundleId: bundleId, names: names, url: URL(fileURLWithPath: path ?? "/Applications/\(names.last ?? bundleId).app"))
    }

    func testNamesResolveAcrossLanguagesCaseAndAccents() {
        let catalog = [
            app("com.apple.Notes", ["备忘录", "Notes"], "/System/Applications/Notes.app"),
            app("com.apple.Safari", ["Safari"]),
            app("com.google.Chrome", ["Google Chrome"]),
            app("com.example.cafe", ["Café Timer"]),
            app("com.apple.Music", ["音乐", "Music"], "/System/Applications/Music.app"),
        ]
        func resolve(_ name: String) -> String? { HostVoiceApps.resolve(name, in: catalog)?.bundleId }
        XCTAssertEqual(resolve("备忘录"), "com.apple.Notes")
        XCTAssertEqual(resolve("notes"), "com.apple.Notes")
        XCTAssertEqual(resolve("Notes.app"), "com.apple.Notes")
        XCTAssertEqual(resolve("  NOTES "), "com.apple.Notes")
        XCTAssertEqual(resolve("com.apple.safari"), "com.apple.Safari")
        XCTAssertEqual(resolve("cafe timer"), "com.example.cafe")
        XCTAssertEqual(resolve("google"), "com.google.Chrome")
        XCTAssertEqual(resolve("音"), "com.apple.Music")
        XCTAssertNil(resolve("Pages"))
        XCTAssertNil(resolve("otes"))
        XCTAssertNil(resolve(""))
        XCTAssertNil(resolve("   "))
        XCTAssertNil(resolve(String(repeating: "n", count: 81)))
    }

    func testAmbiguousNamesMatchNothing() {
        let catalog = [
            app("com.google.Chrome", ["Google Chrome"]),
            app("com.google.Translate", ["Google Translate"]),
            app("com.one.Notes", ["Notes"], "/Applications/Notes One.app"),
            app("com.two.Notes", ["Notes"], "/Applications/Notes Two.app"),
            app("com.apple.Safari", ["Safari"], "/Applications/Safari.app"),
            app("com.apple.Safari", ["Safari"], "/Users/someone/Applications/Safari.app"),
        ]
        XCTAssertNil(HostVoiceApps.resolve("Google", in: catalog))
        XCTAssertNil(HostVoiceApps.resolve("Notes", in: catalog))
        XCTAssertEqual(HostVoiceApps.resolve("Google Chrome", in: catalog)?.bundleId, "com.google.Chrome")
        // An exact name wins over a longer one it prefixes; the first listed copy is used.
        let more = catalog + [app("com.apple.SafariPreview", ["Safari Technology Preview"])]
        XCTAssertEqual(HostVoiceApps.resolve("safari", in: more)?.url.path, "/Applications/Safari.app")
    }
}
