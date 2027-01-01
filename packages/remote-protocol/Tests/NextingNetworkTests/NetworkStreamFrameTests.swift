import Foundation
import Testing
@testable import NextingNetwork

@Suite struct NetworkStreamFrameTests {
    @Test func dataAndControlRoundTrip() throws {
        for m: NetworkStreamMessage in [.data(Data([1, 2, 3])),
                                        .control(.open(service: "device", initiatorKind: "cli", initiatorLabel: "命令行", via: [])),
                                        .control(.opened(path: .tailnet)), .control(.refused(error: "access_off")), .control(.fin), .control(.error(code: "link_disabled"))] {
            #expect(try NetworkStreamCodec.decode(NetworkStreamCodec.encode(m)) == m)
        }
        #expect(try NetworkStreamCodec.encode(.data(Data([9])))[0] == 0x01)
        #expect(try NetworkStreamCodec.encode(.control(.fin))[0] == 0x02)
    }
    @Test func rejectsOversizeUnknownAndMalformed() {
        #expect(throws: NetworkStreamError.tooLarge) { try NetworkStreamCodec.encode(.data(Data(count: 64 * 1024 + 1))) }
        #expect(throws: NetworkStreamError.malformed) { try NetworkStreamCodec.decode(Data([0x07])) }
        #expect(throws: NetworkStreamError.malformed) { try NetworkStreamCodec.decode(Data()) }
        #expect(throws: NetworkStreamError.unknownControl) { try NetworkStreamCodec.decode(Data([0x02]) + Data(#"{"t":"teleport"}"#.utf8)) }
        #expect(throws: NetworkStreamError.malformed) { try NetworkStreamCodec.decode(Data([0x02]) + Data(#"{"t":"opened","path":"moon"}"#.utf8)) }
    }
    @Test func chunksSplitLargeWritesInOrder() throws {
        let payload = Data((0..<(200 * 1024)).map { UInt8($0 % 251) })
        let parts = NetworkStreamCodec.chunks(payload)
        #expect(parts.count == 4)
        let joined = try parts.map { try NetworkStreamCodec.decode($0) }.reduce(into: Data()) { acc, m in if case .data(let d) = m { acc.append(d) } }
        #expect(joined == payload)
        #expect(NetworkStreamCodec.chunks(payload.subdata(in: 10..<(10 + 64 * 1024))).count == 1, "a sliced Data with a non-zero start index")
    }
    @Test func labels() {
        let id = UUID()
        #expect(NetworkStreamLabel.stream(id) == "nn1:" + id.uuidString.lowercased())
        #expect(NetworkStreamLabel.streamId(NetworkStreamLabel.stream(id)) == id)
        #expect(NetworkStreamLabel.streamId("file") == nil)
        #expect(NetworkStreamLabel.streamId(NetworkStreamLabel.control) == nil)
    }
    @Test func backpressureHasHysteresis() {
        var b = NetworkBackpressure()
        let readable = [900 << 10, (1 << 20) + 1, 512 << 10, 200 << 10].map { b.update(buffered: UInt64($0)) }
        #expect(readable == [true, false, false, true], "paused above 1 MiB, still paused above the low-water mark")
    }
}
