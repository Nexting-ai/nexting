#if os(macOS)
    import AppKit
    import NextingRemoteProtocol

    public enum HostCursorAppearance {
        @MainActor
        private static var cachedKind = RemoteCursorKind.arrow.rawValue
        @MainActor
        private static var cachedTIFF: Data?
        @MainActor
        private static var cachedHotspot = NSPoint.zero
        @MainActor
        private static var hasCache = false

        @MainActor
        public static func kind() -> String {
            let cursor = systemCursor()
            let tiff = cursor.image.tiffRepresentation
            if hasCache, tiff == cachedTIFF, cursor.hotSpot == cachedHotspot {
                return cachedKind
            }
            cachedTIFF = tiff
            cachedHotspot = cursor.hotSpot
            hasCache = true
            let resolved = classify(cursor)
            cachedKind = resolved
            return resolved
        }

        @MainActor
        private static func systemCursor() -> NSCursor {
            // currentSystem still sees other apps' cursors; current is this
            // process only. performSelector avoids the 10.13 deprecation.
            let selector = NSSelectorFromString("currentSystem")
            if NSCursor.responds(to: selector),
                let system = NSCursor.perform(selector)?.takeUnretainedValue()
                    as? NSCursor
            {
                return system
            }
            return NSCursor.current
        }

        @MainActor
        private static func classify(_ cursor: NSCursor) -> String {
            if matches(cursor, NSCursor.iBeam)
                || matches(cursor, NSCursor.iBeamCursorForVerticalLayout)
            {
                return RemoteCursorKind.ibeam.rawValue
            }
            if matches(cursor, NSCursor.pointingHand) {
                return RemoteCursorKind.pointingHand.rawValue
            }
            if matches(cursor, NSCursor.openHand) {
                return RemoteCursorKind.openHand.rawValue
            }
            if matches(cursor, NSCursor.closedHand) {
                return RemoteCursorKind.closedHand.rawValue
            }
            if matches(cursor, NSCursor.resizeLeftRight)
                || matches(cursor, NSCursor.resizeLeft)
                || matches(cursor, NSCursor.resizeRight)
            {
                return RemoteCursorKind.resizeHorizontal.rawValue
            }
            if matches(cursor, NSCursor.resizeUpDown)
                || matches(cursor, NSCursor.resizeUp)
                || matches(cursor, NSCursor.resizeDown)
            {
                return RemoteCursorKind.resizeVertical.rawValue
            }
            if matches(cursor, NSCursor.crosshair) {
                return RemoteCursorKind.crosshair.rawValue
            }
            if matches(cursor, NSCursor.operationNotAllowed) {
                return RemoteCursorKind.notAllowed.rawValue
            }
            if matches(cursor, NSCursor.dragCopy)
                || matches(cursor, NSCursor.dragLink)
            {
                return RemoteCursorKind.pointingHand.rawValue
            }
            return RemoteCursorKind.arrow.rawValue
        }

        @MainActor
        private static func matches(_ current: NSCursor, _ candidate: NSCursor) -> Bool {
            if current.hotSpot != candidate.hotSpot { return false }
            let currentTIFF = current.image.tiffRepresentation
            let candidateTIFF = candidate.image.tiffRepresentation
            if let currentTIFF, let candidateTIFF {
                return currentTIFF == candidateTIFF
            }
            return current.image.size == candidate.image.size
        }
    }
#endif
