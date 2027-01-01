#if os(macOS)
  import CoreGraphics
  import Foundation
  import NextingRemoteProtocol
  import Testing
  @testable import NextingRemoteMac

  private final class NativeInputRecorder: @unchecked Sendable {
    struct Entry: Equatable {
      let type: CGEventType
      let destination: RemoteLockScreenInputDelivery
    }

    private let lock = NSLock()
    private var recorded: [Entry] = []
    private var recordedFlags: [CGEventFlags] = []

    func record(_ event: CGEvent, destination: RemoteLockScreenInputDelivery) {
      lock.withLock {
        recorded.append(.init(type: event.type, destination: destination))
        recordedFlags.append(event.flags)
      }
    }

    var entries: [Entry] { lock.withLock { recorded } }
    var flags: [CGEventFlags] { lock.withLock { recordedFlags } }
  }

  struct CGEventPosterTests {
    @Test(arguments: [true, false], [UInt16(0), UInt16(36), UInt16(51)])
    func physicalPressAndReleaseReachOnlyOneDestination(locked: Bool, keyCode: UInt16) async throws
    {
      let recorder = NativeInputRecorder()
      let destination: RemoteLockScreenInputDelivery = locked ? .loginwindow(91) : .hidTap
      let poster = CGEventPoster(delivery: { destination }, deliver: recorder.record)
      try await poster.post(.key(keyCode, true, []))
      try await poster.post(.key(keyCode, false, []))
      #expect(
        recorder.entries == [
          .init(type: .keyDown, destination: destination),
          .init(type: .keyUp, destination: destination),
        ])
    }

    @Test(arguments: [true, false])
    func committedTextReachesOnlyOneDestination(locked: Bool) async throws {
      let recorder = NativeInputRecorder()
      let destination: RemoteLockScreenInputDelivery = locked ? .loginwindow(91) : .hidTap
      let poster = CGEventPoster(delivery: { destination }, deliver: recorder.record)
      try await poster.post(.text("a你"))
      #expect(
        recorder.entries == [
          .init(type: .keyDown, destination: destination),
          .init(type: .keyUp, destination: destination),
        ])
    }

    @Test
    func rightAndMiddleDragsUseTheirNativeQuartzTypes() async throws {
      let recorder = NativeInputRecorder()
      let poster = CGEventPoster(delivery: { .hidTap }, deliver: recorder.record)
      let point = HostPoint(x: 150, y: 150)
      try await poster.post(.drag(.right, point))
      try await poster.post(.drag(.middle, point))
      #expect(recorder.entries == [
        .init(type: .rightMouseDragged, destination: .hidTap),
        .init(type: .otherMouseDragged, destination: .hidTap),
      ])
    }

    @Test(arguments: [true, false])
    func scrollReachesOnlyOneDestination(locked: Bool) async throws {
      let recorder = NativeInputRecorder()
      let destination: RemoteLockScreenInputDelivery = locked ? .loginwindow(91) : .hidTap
      let poster = CGEventPoster(delivery: { destination }, deliver: recorder.record)
      try await poster.post(.scroll(dx: 0, dy: 10))
      #expect(recorder.entries == [.init(type: .scrollWheel, destination: destination)])
    }

    @Test
    func arrowKeysIncludeNumericPadAndSecondaryFnFlagsForMacShortcuts() async throws {
      let recorder = NativeInputRecorder()
      let poster = CGEventPoster(delivery: { .hidTap }, deliver: recorder.record)
      try await poster.post(.key(RemoteMacKeyCode.upArrow, true, [.control]))
      #expect(recorder.flags.count == 1)
      #expect(recorder.flags[0].contains(.maskControl))
      #expect(recorder.flags[0].contains(.maskNumericPad))
      #expect(recorder.flags[0].contains(.maskSecondaryFn))
    }
  }
#endif
