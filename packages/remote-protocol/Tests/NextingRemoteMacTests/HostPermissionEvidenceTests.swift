#if os(macOS)
    @preconcurrency import ApplicationServices
    import XCTest

    @testable import NextingRemoteMac

    final class HostPermissionEvidenceTests: XCTestCase {
        func testRuntimeScopeKeysMatchThePublicSDKOnScopedSystems() throws {
            guard #available(macOS 27.3, *) else { throw XCTSkip("Requires scoped control") }
            let keys = try XCTUnwrap(HostAccessibilityScopeKeys.fromApplicationServices())
            XCTAssertFalse(keys.target.isEmpty)
            XCTAssertFalse(keys.allApplications.isEmpty)
            XCTAssertNotEqual(keys.target, keys.allApplications)
            #if compiler(>=6.4.4)
                XCTAssertEqual(keys.target, kAXTrustedCheckOptionTargetBundleIdentifier as String)
                XCTAssertEqual(keys.allApplications, kAXTrustedCheckTargetAllApplications as String)
            #endif
        }

        func testRuntimeScopeSymbolsRequireTwoDistinctNonemptyCFStrings() throws {
            guard #available(macOS 27.3, *) else { throw XCTSkip("Requires scoped control") }
            func resolve(_ target: CFTypeRef?, _ all: CFTypeRef?) -> HostAccessibilityScopeKeys? {
                withExtendedLifetime((target, all)) {
                    var targetSymbol = target.map { Unmanaged.passUnretained($0) }
                    var allSymbol = all.map { Unmanaged.passUnretained($0) }
                    return HostAccessibilityScopeKeys.fromSymbols(target: &targetSymbol, allApplications: &allSymbol)
                }
            }

            let target = "target" as CFString
            let all = "all" as CFString
            let nonString = try XCTUnwrap(kCFBooleanTrue)
            let keys = try XCTUnwrap(resolve(target, all))
            XCTAssertEqual(keys.target, "target")
            XCTAssertEqual(keys.allApplications, "all")
            XCTAssertNil(HostAccessibilityScopeKeys.fromSymbols(target: nil, allApplications: nil))
            XCTAssertNil(resolve(nil, all))
            XCTAssertNil(resolve(target, nil))
            XCTAssertNil(resolve(nonString, all))
            XCTAssertNil(resolve(target, nonString))
            XCTAssertNil(resolve("" as CFString, all))
            XCTAssertNil(resolve(target, "" as CFString))
            XCTAssertNil(resolve(target, target))
        }

        func testMissingScopeEvidenceNeitherGrantsNorReportsLimitedControl() {
            let access = HostAccessibilityAccess(
                general: {
                    XCTFail("A general check cannot establish scope")
                    return true
                },
                legacyQuery: {
                    XCTFail("Never fall back to a system-wide query")
                    return true
                },
                scoped: { _ in nil }
            )
            let snapshot = access.snapshot(screenRecording: true)
            XCTAssertFalse(snapshot.accessibilityScopeKnown)
            XCTAssertFalse(snapshot.accessibility)
            XCTAssertFalse(snapshot.accessibilityLimited)
            XCTAssertFalse(snapshot.isReady)
            XCTAssertFalse(access.allApplications())
            XCTAssertFalse(access.canControl("com.example.first"))
        }

        func testWholeMacGrantAndRevocationAreReadAgainOnEachCheck() {
            var full = false
            let access = HostAccessibilityAccess(
                general: { false }, legacyQuery: { true },
                scoped: { full && $0 == .allApplications }
            )
            XCTAssertTrue(access.snapshot(screenRecording: true).accessibilityScopeKnown)
            XCTAssertFalse(access.allApplications())
            full = true
            XCTAssertTrue(access.snapshot(screenRecording: true).isReady)
            full = false
            XCTAssertFalse(access.allApplications())
            XCTAssertFalse(access.snapshot(screenRecording: true).isReady)
        }

        func testLimitedControlCannotAuthorizeTheWholeDesktopOrAnotherTarget() {
            var granted = true
            let access = HostAccessibilityAccess(
                general: { granted },
                legacyQuery: {
                    XCTFail("Do not probe arbitrary apps for scoped grants")
                    return true
                },
                scoped: { granted && $0 == .application("com.example.first") }
            )
            let snapshot = access.snapshot(screenRecording: true)
            XCTAssertTrue(snapshot.accessibilityLimited)
            XCTAssertFalse(snapshot.accessibility)
            XCTAssertFalse(snapshot.isReady)
            XCTAssertFalse(access.allApplications())
            XCTAssertTrue(access.canControl("com.example.first"))
            XCTAssertFalse(access.canControl("com.example.second"))
            XCTAssertFalse(access.canControl(nil))
            XCTAssertFalse(access.canControl(""))
            granted = false
            XCTAssertFalse(access.canControl("com.example.first"))
            XCTAssertFalse(access.snapshot(screenRecording: true).accessibilityLimited)
        }

        func testOnlyAnExplicitAllApplicationsGrantCanEnableWholeDesktopControl() {
            let access = HostAccessibilityAccess(general: { true }, legacyQuery: { false }, scoped: { _ in true })
            XCTAssertTrue(access.allApplications())
            XCTAssertTrue(access.snapshot(screenRecording: true).isReady)
            XCTAssertFalse(access.snapshot(screenRecording: false).isReady)
            XCTAssertFalse(access.snapshot(screenRecording: true).accessibilityLimited)
        }

        func testLegacyControlStillAcceptsTheHostProbeButDictationRequiresTrust() {
            let access = HostAccessibilityAccess(general: { false }, legacyQuery: { true }, scoped: nil)
            XCTAssertTrue(access.allApplications())
            XCTAssertFalse(access.canControl("com.example.first"))
            XCTAssertEqual(access.snapshot(screenRecording: true), .init(screenRecording: true, accessibility: true))
        }

        func testScreenRecordingIgnoresPreflightWhenForeignWindowTitlesAreReadable() {
            XCTAssertTrue(
                HostPermissionEvidence.screenRecordingGranted(
                    preflight: false,
                    readsForeignWindowTitle: true
                )
            )
            XCTAssertTrue(
                HostPermissionEvidence.screenRecordingGranted(
                    preflight: true,
                    readsForeignWindowTitle: false
                )
            )
            XCTAssertFalse(
                HostPermissionEvidence.screenRecordingGranted(
                    preflight: false,
                    readsForeignWindowTitle: false
                )
            )
        }

        func testForeignWindowTitleIgnoresOwnWindowsAndWindowServerChrome() {
            XCTAssertTrue(
                HostPermissionEvidence.isForeignTitledWindow(
                    owner: "Finder",
                    title: "Desktop",
                    ownerPid: 99,
                    selfPid: 1
                )
            )
            XCTAssertFalse(
                HostPermissionEvidence.isForeignTitledWindow(
                    owner: "Nexting",
                    title: "System permissions",
                    ownerPid: 1,
                    selfPid: 1
                )
            )
            XCTAssertFalse(
                HostPermissionEvidence.isForeignTitledWindow(
                    owner: "Window Server",
                    title: "Menubar",
                    ownerPid: 88,
                    selfPid: 1
                )
            )
            XCTAssertFalse(
                HostPermissionEvidence.isForeignTitledWindow(
                    owner: "Finder",
                    title: "",
                    ownerPid: 99,
                    selfPid: 1
                )
            )
            XCTAssertFalse(
                HostPermissionEvidence.isForeignTitledWindow(
                    owner: "Finder",
                    title: nil,
                    ownerPid: 99,
                    selfPid: 1
                )
            )
        }

        func testAccessibilityTreatsASuccessfulSystemWideQueryAsGranted() {
            XCTAssertTrue(
                HostPermissionEvidence.accessibilityGranted(
                    trusted: false,
                    systemWideQuerySucceeded: true
                )
            )
            XCTAssertTrue(
                HostPermissionEvidence.accessibilityGranted(
                    trusted: true,
                    systemWideQuerySucceeded: false
                )
            )
            XCTAssertFalse(
                HostPermissionEvidence.accessibilityGranted(
                    trusted: false,
                    systemWideQuerySucceeded: false
                )
            )
        }
    }
#endif
