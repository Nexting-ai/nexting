import Testing
@testable import NextingRemoteProtocol

@Suite("RemoteCursorOverlayLayout")
struct RemoteCursorOverlayLayoutTests {
    private let phone = RemoteSize(width: 390, height: 844)
    private let builtIn = RemoteSize(width: 1_512, height: 982)

    @Test
    func pictureScaleIsFitTimesViewportZoom() {
        let oneX = RemoteCursorOverlayLayout.pictureScale(
            viewport: phone,
            remotePixels: builtIn,
            zoom: 1
        )
        let zoomed = RemoteCursorOverlayLayout.pictureScale(
            viewport: phone,
            remotePixels: builtIn,
            zoom: 1.9
        )
        let fit = min(phone.width / builtIn.width, phone.height / builtIn.height)
        #expect(abs(oneX - fit) < 0.0001)
        #expect(abs(zoomed - fit * 1.9) < 0.0001)
    }

    @Test
    func overlaySizeMatchesTheMacArrowOnThePicture() {
        let scale = RemoteCursorOverlayLayout.pictureScale(
            viewport: phone,
            remotePixels: builtIn,
            zoom: 1.9
        )
        let size = RemoteCursorOverlayLayout.size(pictureScale: scale)
        #expect(
            abs(size.width - RemoteCursorOverlayLayout.macArrowWidth * scale)
                < 0.001
        )
        #expect(
            abs(size.height - RemoteCursorOverlayLayout.macArrowHeight * scale)
                < 0.001
        )
        #expect(size.width != RemoteCursorOverlayMetrics.width)
        #expect(size.height != RemoteCursorOverlayMetrics.height)
    }

    @Test
    func ibeamAndResizeHotspotsSitOnTheCenterNotTheArrowTip() {
        let ibeam = RemoteCursorOverlayLayout.hotspotFraction(
            kind: RemoteCursorKind.ibeam.rawValue
        )
        let resize = RemoteCursorOverlayLayout.hotspotFraction(
            kind: RemoteCursorKind.resizeHorizontal.rawValue
        )
        let arrow = RemoteCursorOverlayLayout.hotspotFraction(
            kind: RemoteCursorKind.arrow.rawValue
        )
        #expect(ibeam == RemotePoint(x: 0.5, y: 0.5))
        #expect(resize == RemotePoint(x: 0.5, y: 0.5))
        #expect(arrow == RemotePoint(x: 0, y: 0))
        let size = RemoteCursorOverlayLayout.size(
            kind: RemoteCursorKind.ibeam.rawValue,
            pictureScale: 2
        )
        #expect(size.width == 16)
        #expect(size.height == 44)
        let center = RemoteCursorOverlayLayout.swiftUICenter(
            tip: .init(x: 100, y: 80),
            size: size,
            kind: RemoteCursorKind.ibeam.rawValue
        )
        #expect(abs(center.x - 100) < 0.0001)
        #expect(abs(center.y - 80) < 0.0001)
    }

    @Test
    func swiftUIPositionPutsTheTipOnTheRemotePoint() {
        let tip = RemotePoint(x: 120, y: 80)
        let size = RemoteSize(width: 11.4, height: 16.6)
        let position = RemoteCursorOverlayLayout.swiftUICenter(
            tip: tip,
            size: size
        )
        #expect(abs(position.x - (tip.x + size.width / 2)) < 0.0001)
        #expect(abs(position.y - (tip.y + size.height / 2)) < 0.0001)
        let hotspot = RemoteCursorOverlayLayout.viewHotspot(size: size)
        #expect(abs((position.x - size.width / 2) + hotspot.x - tip.x) < 0.0001)
        #expect(abs((position.y - size.height / 2) + hotspot.y - tip.y) < 0.0001)
    }

    @Test
    func closeButtonAtTopRightLandsOnTheCroppedDesktop() {
        let encoded = RemoteSize(width: 1_920, height: 1_080)
        let presented = RemoteEncodedContentLayout.presentedPixels(
            source: builtIn,
            encoded: encoded
        )
        var viewport = RemoteViewportState()
        viewport.zoom(
            to: 1.9,
            anchor: .init(x: phone.width / 2, y: phone.height / 2),
            viewport: phone,
            remotePixels: presented
        )
        let close = RemotePoint(
            x: presented.width * 0.92,
            y: presented.height * 0.08
        )
        let viewPoint = viewport.viewportPoint(
            for: close,
            viewport: phone,
            remotePixels: presented
        )
        let roundTrip = viewport.remotePoint(
            for: viewPoint,
            viewport: phone,
            remotePixels: presented
        )
        #expect(abs(roundTrip.x - close.x) < 0.5)
        #expect(abs(roundTrip.y - close.y) < 0.5)
        let usingEncoded = RemoteViewportState().viewportPoint(
            for: .init(
                x: encoded.width * 0.92,
                y: encoded.height * 0.08
            ),
            viewport: phone,
            remotePixels: encoded
        )
        #expect(abs(usingEncoded.x - viewPoint.x) > 8)
    }
}

@Test func cursorSizeStaysInDisplayPointsAcrossVideoDegradationAndRetina() {
    let phone = RemoteSize(width: 390, height: 844)
    let desktop = RemoteSize(width: 1512, height: 982)
    for zoom in [1.0, 1.9, 3.0] {
        for encodedWidth in [320.0, 960, 1280, 1920, 3024] {
            let encoded = RemoteSize(width: encodedWidth, height: encodedWidth * 9 / 16)
            let content = RemoteEncodedContentLayout.presentedPixels(source: desktop, encoded: encoded)
            let scale = RemoteCursorOverlayLayout.pictureScale(
                viewport: phone, remotePixels: content, zoom: zoom, displayPoints: desktop)
            let arrow = RemoteCursorOverlayLayout.size(pictureScale: scale)
            #expect(abs(arrow.height - 16 * phone.width / desktop.width * zoom) < 0.0001)
        }
    }
}
