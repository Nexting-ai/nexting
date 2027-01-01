#if os(macOS)
    import CryptoKit
    import Foundation
    import IOKit

    /// Stable per-machine identity for remote-host dedup: SHA-256 of the
    /// hardware IOPlatformUUID. Survives app reinstalls and keychain loss
    /// (unlike the Secure Enclave credential), so Cloud can upsert one host
    /// row per physical Mac instead of stacking duplicate device cards.
    /// Only the hash ever leaves the device.
    public enum HostMachineIdentity {
        /// IOPlatformUUID cannot change within a process lifetime, so the
        /// IOKit lookup + hash runs once and is cached. A first-call
        /// failure caches nil — enrollment/presence simply omit machineId.
        private static let cached: String? = computeHashedId()

        public static func hashedId() -> String? {
            cached
        }

        private static func computeHashedId() -> String? {
            let service = IOServiceGetMatchingService(
                kIOMainPortDefault,
                IOServiceMatching("IOPlatformExpertDevice")
            )
            guard service != IO_OBJECT_NULL else { return nil }
            defer { IOObjectRelease(service) }
            guard
                let uuid = IORegistryEntryCreateCFProperty(
                    service,
                    kIOPlatformUUIDKey as CFString,
                    kCFAllocatorDefault,
                    0
                )?.takeRetainedValue() as? String
            else { return nil }
            let digest = SHA256.hash(data: Data(uuid.utf8))
            return digest.map { String(format: "%02x", $0) }.joined()
        }
    }
#endif
