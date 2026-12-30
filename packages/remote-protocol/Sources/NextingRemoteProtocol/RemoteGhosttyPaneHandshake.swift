import Foundation

/// Stable Ghostty (1.3.x) scripting has no terminal `tty`/`pid`. Its
/// `working directory` is the pane's last OSC 7 report, so a one-shot nonce
/// written to a registered Agent's TTY names the pane exactly: the focused
/// surface reports the nonce only when it owns that TTY. Every probed TTY is
/// restored to its process directory afterwards.
public enum RemoteGhosttyPaneHandshake {
    /// Never `/tmp/nexting-cc-*`: that is the bridge's stable inject target.
    public static func probePath(nonce: String) -> String {
        "/tmp/.nexting-pane-" + nonce
    }

    /// OSC 7 with host `localhost`; Ghostty ignores an empty host.
    public static func sequence(path: String) -> Data? {
        guard path.hasPrefix("/"), path.utf8.count <= 1024,
              !path.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f }),
              let encoded = path.addingPercentEncoding(withAllowedCharacters: pathAllowed)
        else { return nil }
        return Data("\u{1b}]7;file://localhost\(encoded)\u{07}".utf8)
    }

    /// `probes` maps TTY → nonce path. Only an exact, unique report matches.
    public static func tty(reportedWorkingDirectory: String?, probes: [String: String]) -> String? {
        guard let reported = reportedWorkingDirectory, !reported.isEmpty else { return nil }
        let hits = probes.filter { $0.value == reported }
        return hits.count == 1 ? hits.first?.key : nil
    }

    private static let pathAllowed: CharacterSet = {
        var set = CharacterSet.urlPathAllowed
        set.remove(charactersIn: ";")
        return set
    }()
}
