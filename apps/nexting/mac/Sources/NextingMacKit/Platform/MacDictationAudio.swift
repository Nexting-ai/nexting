import Foundation

enum MacDictationFailure: String, Error, Equatable, Sendable {
    case microphoneDenied
    case microphoneUnavailable
    case network
    case signedOut
    case recognition
    case accessibility
    /// Secure Event Input is on (password field): nothing is pasted.
    case secureInput
    /// The frontmost app changed between resolving the target and ⌘V.
    case targetChanged
}

enum MacDictationWAV {
    static let sampleRate = 16_000

    static func encode(pcm: Data, sampleRate: Int = sampleRate) -> Data {
        var wav = Data(capacity: 44 + pcm.count)
        func ascii(_ value: String) { wav.append(contentsOf: Array(value.utf8)) }
        func u16(_ value: UInt16) { withUnsafeBytes(of: value.littleEndian) { wav.append(contentsOf: $0) } }
        func u32(_ value: UInt32) { withUnsafeBytes(of: value.littleEndian) { wav.append(contentsOf: $0) } }
        ascii("RIFF")
        u32(UInt32(36 + pcm.count))
        ascii("WAVEfmt ")
        u32(16)
        u16(1)
        u16(1)
        u32(UInt32(sampleRate))
        u32(UInt32(sampleRate * 2))
        u16(2)
        u16(16)
        ascii("data")
        u32(UInt32(pcm.count))
        wav.append(pcm)
        return wav
    }

    static func durationMs(pcmBytes: Int, sampleRate: Int = sampleRate) -> Int {
        Int((Double(pcmBytes) / Double(sampleRate * 2) * 1000).rounded())
    }
}
