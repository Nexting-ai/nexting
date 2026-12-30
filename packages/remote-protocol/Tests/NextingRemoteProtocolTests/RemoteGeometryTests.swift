import Testing
@testable import NextingRemoteProtocol

@Test
func mapsViewportCenterIntoRetinaPixelCenter() {
    let transform = RemoteDisplayTransform(
        remotePixels: .init(width: 2_560, height: 1_440),
        viewportPoints: .init(width: 390, height: 844),
        contentMode: .fit
    )

    #expect(
        transform.remotePoint(for: .init(x: 195, y: 422))
            == .init(x: 1_280, y: 720)
    )
}

@Test
func clampsTouchesInLetterboxToTheNearestRemoteEdge() {
    let transform = RemoteDisplayTransform(
        remotePixels: .init(width: 1_920, height: 1_080),
        viewportPoints: .init(width: 390, height: 844),
        contentMode: .fit
    )

    #expect(
        transform.remotePoint(for: .init(x: 195, y: 0))
            == .init(x: 960, y: 0)
    )
    #expect(
        transform.remotePoint(for: .init(x: 195, y: 844))
            == .init(x: 960, y: 1_080)
    )
}

@Test
func rotationPreservesCenterAndMapsOrientedCorners() {
    let transform = RemoteDisplayTransform(
        remotePixels: .init(width: 1_920, height: 1_080),
        viewportPoints: .init(width: 1_080, height: 1_920),
        contentMode: .fit,
        rotation: .degrees90
    )

    #expect(
        transform.remotePoint(for: .init(x: 540, y: 960))
            == .init(x: 960, y: 540)
    )
    #expect(
        transform.remotePoint(for: .init(x: 0, y: 0))
            == .init(x: 0, y: 1_080)
    )
}

@Test
func remotePixelsNormalizeIndependentlyOfEncodedResolution() {
    #expect(
        RemotePoint(x: 960, y: 540).normalized(
            in: .init(width: 1_920, height: 1_080)
        ) == .init(x: 0.5, y: 0.5)
    )
    #expect(
        RemotePoint(x: -40, y: 2_000).normalized(
            in: .init(width: 1_920, height: 1_080)
        ) == .init(x: 0, y: 1)
    )
    #expect(
        RemotePoint(x: 10, y: 10).normalized(
            in: .init(width: 0, height: 1_080)
        ) == .init(x: 0, y: 0)
    )
}
