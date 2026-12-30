import Foundation
import Testing
@testable import NextingRemoteProtocol

@Test
func metricSummaryUsesNearestRankPercentiles() throws {
    let summary = try RemoteMetricSummary(samples: [8, 10, 12, 30])

    #expect(summary.count == 4)
    #expect(summary.p50 == 10)
    #expect(summary.p95 == 30)
    #expect(summary.p99 == 30)
    #expect(summary.maximum == 30)
}

@Test
func metricSummaryRejectsEmptyOrNonFiniteSamples() {
    #expect(throws: RemoteTraceError.noSamples) {
        try RemoteMetricSummary(samples: [])
    }
    #expect(throws: RemoteTraceError.nonFiniteSample) {
        try RemoteMetricSummary(samples: [1, .infinity])
    }
}

@Test
func traceRoundTripsStableStageNames() throws {
    let trace = RemoteTraceEvent(
        traceId: "trace-1",
        sequence: 7,
        stage: .encodedFrame,
        monotonicNs: 99,
        frameId: 42,
        inputSequence: nil,
        attributes: ["codec": "h264"]
    )

    let encoded = try JSONEncoder().encode(trace)
    let decoded = try JSONDecoder().decode(RemoteTraceEvent.self, from: encoded)

    #expect(decoded == trace)
    #expect(String(decoding: encoded, as: UTF8.self).contains("\"frame.encoded\""))
}
