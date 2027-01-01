import Foundation
import XCTest
@testable import NextingRemoteProtocol

final class TerminalWireCodecTests: XCTestCase {
    private var fixtures: URL {
        URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("shared/remote-terminal/fixtures")
    }
    private func hex(_ s: String) -> Data { Data(stride(from: 0, to: s.count, by: 2).map { i in let a = s.index(s.startIndex, offsetBy: i); return UInt8(s[a..<s.index(a, offsetBy: 2)], radix: 16)! }) }
    func testFrozenApplicationVectors() throws {
        let vectors = try JSONDecoder().decode([[String: TerminalJSON]].self, from: Data(contentsOf: fixtures.appendingPathComponent("wire-v1.json")))
        for vector in vectors {
            let header = try XCTUnwrap(vector["header"]?.object)
            let type = try XCTUnwrap(header["type"]?.string)
            let bytes = hex(try XCTUnwrap(vector["frameHex"]?.string))
            let decoded = try TerminalWireCodec.decode(bytes, channel: TerminalWireCodec.channel(for: type))
            XCTAssertEqual(decoded.header, header)
            XCTAssertEqual(try TerminalWireCodec.decode(TerminalWireCodec.encode(decoded), channel: TerminalWireCodec.channel(for: type)), decoded)
        }
    }
    func testDuplicateAndEscapedDuplicateKeysRejected() throws {
        for json in [#"{"key":1,"key":2}"#, #"{"key":1,"\u006bey":2}"#, #"{"a":[{"x":1,"x":2}]}"#] {
            XCTAssertThrowsError(try TerminalWireCodec.strictJSON(Data(json.utf8)))
        }
        XCTAssertNoThrow(try TerminalWireCodec.strictJSON(Data(#"{"a":{"x":1},"b":{"x":2}}"#.utf8)))
    }
    func testAdmissionNeverReachesApplicationCodec() throws {
        let frame = TerminalFrame(header: ["v": .number(1), "type": .string("terminalAdmission"), "requestId": .string("r1"), "hostId": .string("h1"), "transportId": .string("t1"), "ticket": .string("ticket")])
        XCTAssertThrowsError(try TerminalWireCodec.encode(frame))
        let bytes = try TerminalWireCodec.encode(frame, native: true)
        XCTAssertEqual(try TerminalWireCodec.decode(bytes, channel: TerminalWireCodec.control, native: true), frame)
        XCTAssertThrowsError(try TerminalWireCodec.decode(bytes, channel: TerminalWireCodec.control))
        XCTAssertThrowsError(try TerminalWireCodec.decode(bytes + Data([0]), channel: TerminalWireCodec.control, native: true))
    }
}

extension TerminalWireCodecTests {
    func testNativePasswordVectorAndStrictBoundaries() throws {
        let value = try JSONDecoder().decode([String: TerminalJSON].self, from: Data(contentsOf: fixtures.appendingPathComponent("native-only-v1.json")))
        let bytes = hex(try XCTUnwrap(value["frameHex"]?.string))
        let frame = try TerminalWireCodec.decode(bytes, channel: TerminalWireCodec.control, native: true)
        XCTAssertEqual(frame.type, "nativeAuthSubmit")
        XCTAssertThrowsError(try TerminalWireCodec.decode(bytes, channel: TerminalWireCodec.control))
        XCTAssertThrowsError(try TerminalWireCodec.decode(bytes, channel: TerminalWireCodec.output, native: true))
        for payload in [Data(), Data(repeating: 1, count: 4097), Data([0xff])] {
            XCTAssertThrowsError(try TerminalWireCodec.encode(.init(header: frame.header, payload: payload), native: true))
        }
    }
    func testHeaderUnknownFieldsUInt64AndPurpose() throws {
        var common: [String: TerminalJSON] = ["v": .number(1), "requestId": .string("r"), "transportId": .string("t"), "hostId": .string("h"), "managerEpoch": .string("m"), "policyVersion": .string("18446744073709551615"), "stopGeneration": .string("0"), "type": .string("list")]
        XCTAssertNoThrow(try TerminalWireCodec.encode(.init(header: common)))
        for counter in ["18446744073709551616", "01", "-1", "1.0", "1\n"] {
            common["policyVersion"] = .string(counter)
            XCTAssertThrowsError(try TerminalWireCodec.encode(.init(header: common)))
        }
        common["policyVersion"] = .string("1"); common["extra"] = .bool(true)
        XCTAssertThrowsError(try TerminalWireCodec.encode(.init(header: common)))
        common.removeValue(forKey: "extra"); common["v"] = .bool(true)
        XCTAssertThrowsError(try TerminalWireCodec.encode(.init(header: common)))
        common["v"] = .number(1); common["type"] = .string("authRequest"); common["purpose"] = .string("takeover")
        XCTAssertThrowsError(try TerminalWireCodec.encode(.init(header: common)))
        common["ptyId"] = .string("p"); common["expectedAttachEpoch"] = .string("0")
        XCTAssertNoThrow(try TerminalWireCodec.encode(.init(header: common)))
        common["purpose"] = .string("access")
        XCTAssertThrowsError(try TerminalWireCodec.encode(.init(header: common)))
    }
}
