import CryptoKit
import Foundation

/// Cursor desktop identity is Glass `selectedAgent`, never a title, directory
/// or recency guess. The phone catalog key is the hashed Desktop id.
public enum RemoteCursorSessionPolicy {
    public static func catalogSessionId(sourceDeviceId: String, nativeThreadId: String) -> String? {
        let device = sourceDeviceId.trimmingCharacters(in: .whitespacesAndNewlines)
        let native = nativeThreadId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !device.isEmpty, device.utf8.count <= 256, UUID(uuidString: native) != nil, native != "new"
        else { return nil }
        let digest = SHA256.hash(data: Data(native.utf8))
        let hex = digest.map { String(format: "%02x", $0) }.joined()
        let id = "desktop:\(device):\(hex)"
        return id.utf8.count <= 256 ? id : nil
    }

    public static func resolvedSessionId(
        selectedAgent: String?,
        composerValue: String?,
        isSubagent: Int,
        sourceDeviceId: String
    ) -> String? {
        guard isSubagent == 0, let selectedAgent else { return nil }
        let native = selectedAgent.trimmingCharacters(in: .whitespacesAndNewlines)
        guard native != "empty-state-draft",
            let catalog = catalogSessionId(sourceDeviceId: sourceDeviceId, nativeThreadId: native),
            let composerValue, let data = composerValue.data(using: .utf8),
            let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            object["isBestOfNSubcomposer"] as? Bool != true,
            let composerId = object["composerId"] as? String,
            UUID(uuidString: composerId) != nil,
            composerId.caseInsensitiveCompare(native) == .orderedSame
        else { return nil }
        return catalog
    }
}
