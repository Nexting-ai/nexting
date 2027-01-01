import Testing
@testable import NextingRemoteProtocol

@Suite("RemoteEncodedContentLayout")
struct RemoteEncodedContentLayoutTests {
    private let builtIn = RemoteSize(width: 1_512, height: 982)
    private let locked = RemoteSize(width: 1_920, height: 1_080)
    private let phone = RemoteSize(width: 390, height: 844)

    @Test
    func smallerDisplayNestsCenteredInTheLockedEncode() {
        let rect = RemoteEncodedContentLayout.contentRect(
            source: builtIn,
            encoded: locked
        )
        let scale = min(1_920.0 / 1_512.0, 1_080.0 / 982.0)
        #expect(abs(rect.size.width - 1_512 * scale) < 0.001)
        #expect(abs(rect.size.height - 1_080) < 0.001)
        #expect(abs(rect.origin.x - (1_920 - rect.size.width) / 2) < 0.001)
        #expect(abs(rect.origin.y) < 0.001)
    }

    @Test
    func presentedPixelsDropTheLetterbox() {
        let presented = RemoteEncodedContentLayout.presentedPixels(
            source: builtIn,
            encoded: locked
        )
        #expect(presented.height == 1_080)
        #expect(presented.width < 1_920)
        #expect(presented.width == RemoteEncodedContentLayout.contentRect(
            source: builtIn,
            encoded: locked
        ).size.width)
    }

    @Test
    func matchingDisplayUsesTheFullFrame() {
        let rect = RemoteEncodedContentLayout.contentRect(
            source: locked,
            encoded: locked
        )
        #expect(rect.origin.x == 0)
        #expect(rect.origin.y == 0)
        #expect(rect.size == locked)
        #expect(
            RemoteEncodedContentLayout.presentedPixels(
                source: locked,
                encoded: locked
            ) == locked
        )
    }

    @Test
    func missingSourceUsesTheEncodedFrame() {
        #expect(
            RemoteEncodedContentLayout.presentedPixels(
                source: nil,
                encoded: locked
            ) == locked
        )
        let rect = RemoteEncodedContentLayout.contentRect(
            source: nil,
            encoded: locked
        )
        #expect(rect.size == locked)
        #expect(rect.origin.x == 0)
        #expect(rect.origin.y == 0)
    }

    @Test
    func invalidSizesFallBackToTheEncodedFrame() {
        let presented = RemoteEncodedContentLayout.presentedPixels(
            source: .init(width: 0, height: 982),
            encoded: locked
        )
        #expect(presented == locked)
    }

    @Test
    func edgeToEdgeFitUsesPresentedPixelsNotTheEncodedCanvas() {
        let presented = RemoteEncodedContentLayout.presentedPixels(
            source: builtIn,
            encoded: locked
        )
        let presentedScale = min(
            phone.width / presented.width,
            phone.height / presented.height
        )
        let encodedScale = min(
            phone.width / locked.width,
            phone.height / locked.height
        )
        let nestedDrawnWidth =
            RemoteEncodedContentLayout.contentRect(
                source: builtIn,
                encoded: locked
            ).size.width * encodedScale
        #expect(abs(presented.width * presentedScale - phone.width) < 0.01)
        #expect(nestedDrawnWidth < phone.width - 40)
    }

    @Test
    func sourcePixelsReadTheActiveDisplayNativeSize() {
        let displays = [
            RemoteDisplayInfo(
                id: "1",
                frameX: 0,
                frameY: 0,
                frameWidth: 1_512,
                frameHeight: 982,
                pixelWidth: 1_512,
                pixelHeight: 982,
                isMain: true
            ),
            RemoteDisplayInfo(
                id: "2",
                frameX: 1_512,
                frameY: 0,
                frameWidth: 1_920,
                frameHeight: 1_080,
                pixelWidth: 1_920,
                pixelHeight: 1_080,
                isMain: false
            ),
        ]
        #expect(
            RemoteEncodedContentLayout.sourcePixels(
                displays: displays,
                activeId: "1"
            ) == builtIn
        )
        #expect(
            RemoteEncodedContentLayout.sourcePixels(
                displays: displays,
                activeId: "2"
            ) == locked
        )
        #expect(
            RemoteEncodedContentLayout.sourcePixels(
                displays: displays,
                activeId: "missing"
            ) == nil
        )
    }

    @Test
    func coreImageCropFlipsTopLeftVideoIntoCIOrigin() {
        let topBar = RemoteRect(
            origin: .init(x: 0, y: 50),
            size: .init(width: 1_920, height: 980)
        )
        let ci = RemoteEncodedContentLayout.coreImageCropRect(
            content: topBar,
            imageHeight: 1_080
        )
        #expect(abs(ci.origin.x) < 0.001)
        #expect(abs(ci.origin.y - 50) < 0.001)
        #expect(abs(ci.size.width - 1_920) < 0.001)
        #expect(abs(ci.size.height - 980) < 0.001)

        let sideBar = RemoteEncodedContentLayout.contentRect(
            source: builtIn,
            encoded: locked
        )
        let sideCI = RemoteEncodedContentLayout.coreImageCropRect(
            content: sideBar,
            imageHeight: locked.height
        )
        #expect(abs(sideCI.origin.x - sideBar.origin.x) < 0.001)
        #expect(abs(sideCI.origin.y) < 0.001)
        #expect(abs(sideCI.size.height - locked.height) < 0.001)
    }

    @Test
    func relativeDeltaScalesPresentedPixelsOntoTheEncodedCanvas() {
        let presented = RemoteEncodedContentLayout.presentedPixels(
            source: builtIn,
            encoded: locked
        )
        let encoded = RemoteEncodedContentLayout.encodedDelta(
            presentedDx: presented.width,
            presentedDy: presented.height,
            presented: presented,
            encoded: locked
        )
        #expect(abs(encoded.dx - locked.width) < 0.001)
        #expect(abs(encoded.dy - locked.height) < 0.001)
        let identity = RemoteEncodedContentLayout.encodedDelta(
            presentedDx: 10,
            presentedDy: 20,
            presented: locked,
            encoded: locked
        )
        #expect(identity.dx == 10)
        #expect(identity.dy == 20)
    }

    @Test
    func presentedTouchLeftEdgeIsDisplayOrigin() {
        let presented = RemoteEncodedContentLayout.presentedPixels(
            source: builtIn,
            encoded: locked
        )
        let touch = RemoteDisplayTransform(
            remotePixels: presented,
            viewportPoints: phone,
            contentMode: .fit
        ).remotePoint(for: .init(x: 0, y: 422))
        #expect(abs(touch.x) < 1)
        let unit = touch.normalized(in: presented)
        #expect(abs(unit.x) < 0.01)
    }
}
