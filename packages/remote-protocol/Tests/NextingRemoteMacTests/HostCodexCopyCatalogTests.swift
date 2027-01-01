import Foundation
import Testing
@testable import NextingRemoteMac

struct HostCodexCopyCatalogTests {
    private let command = Data("{id:`copyDeeplink`,electron:{defaultKeybindings:[{key:`CmdOrCtrl+Alt+L`}]}}".utf8)

    private func archive(command: Data, offset: Int = 0, unpacked: Bool = false) throws -> Data {
        let json = try JSONSerialization.data(withJSONObject: ["files": [".vite": ["files": ["build": ["files": [
            "src-hashed.js": ["size": command.count, "offset": String(offset), "unpacked": unpacked]
        ]]]]]])
        let padding = (4 - json.count % 4) % 4
        var result = Data()
        for value in [4, 8 + json.count + padding, 4 + json.count + padding, json.count] {
            var word = UInt32(value).littleEndian
            withUnsafeBytes(of: &word) { result.append(contentsOf: $0) }
        }
        result.append(json)
        result.append(Data(repeating: 0, count: padding + max(offset, 0)))
        result.append(command)
        return result
    }

    @Test func readsIndexedCommandInsteadOfScanningUnrelatedArchivePayload() throws {
        let data = try archive(command: command, offset: 8_000_000)
        var bytes = 0
        let result = HostCodexCopyCatalog.supportsCopy(fileSize: UInt64(data.count), read: { offset, count in
            bytes += count
            return data.subdata(in: Int(offset)..<(Int(offset) + count))
        })
        #expect(result == true)
        #expect(bytes < 4096)
    }

    @Test func cancelledReadDoesNotScanOrCacheUnsupported() throws {
        let data = try archive(command: command)
        var reads = 0
        let result = HostCodexCopyCatalog.supportsCopy(fileSize: UInt64(data.count), isCurrent: { reads < 1 }, read: { offset, count in
            reads += 1
            return data.subdata(in: Int(offset)..<(Int(offset) + count))
        })
        #expect(result == nil)
        #expect(reads == 1)
    }

    @Test func ignoresUnpackedAndOutOfBoundsMembers() throws {
        for data in [try archive(command: command, unpacked: true), try archive(command: command, offset: -1), Data(repeating: 255, count: 16)] {
            let result = HostCodexCopyCatalog.supportsCopy(fileSize: UInt64(data.count), read: { offset, count in
                guard offset <= data.count, count <= data.count - Int(offset) else { return nil }
                return data.subdata(in: Int(offset)..<(Int(offset) + count))
            })
            #expect(result == false)
        }
    }

    @Test func doesNotUseCommandStringsOutsideTheElectronBundle() throws {
        var data = try archive(command: Data("not a command".utf8))
        data.append(command)
        #expect(HostCodexCopyCatalog.supportsCopy(fileSize: UInt64(data.count), read: { offset, count in
            data.subdata(in: Int(offset)..<(Int(offset) + count))
        }) == false)
    }
    @Test func cancellationDuringChunkedReadDiscardsThePartialCatalog() throws {
        let largeCommand = Data(repeating: 32, count: 200_000) + command
        let data = try archive(command: largeCommand)
        var reads = 0
        let result = HostCodexCopyCatalog.supportsCopy(fileSize: UInt64(data.count), isCurrent: { reads < 3 }, read: { offset, count in
            reads += 1
            #expect(count <= 65_536)
            return data.subdata(in: Int(offset)..<(Int(offset) + count))
        })
        #expect(result == nil)
        #expect(reads == 3)
        // An interrupted attempt must be able to succeed on an explicit retry.
        #expect(HostCodexCopyCatalog.supportsCopy(fileSize: UInt64(data.count), read: { offset, count in
            data.subdata(in: Int(offset)..<(Int(offset) + count))
        }) == true)
    }

    @Test func truncatedReadCannotAuthorizeCopy() throws {
        let data = try archive(command: command)
        #expect(HostCodexCopyCatalog.supportsCopy(fileSize: UInt64(data.count), read: { _, count in
            Data(repeating: 0, count: max(0, count - 1))
        }) == nil)
    }

}
