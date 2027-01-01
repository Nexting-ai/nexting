import Foundation

/// Token access for the shared SDP candidate grammar
/// (`candidate:foundation component protocol priority ip port typ type ...`).
/// Validation stays with each caller; this only locates declared attributes.
public enum RemoteIceCandidateAttributes {
    public static func type(of candidate: String) -> String? {
        let tokens = candidate.split(whereSeparator: \.isWhitespace)
        guard let index = tokens.firstIndex(of: "typ"),
              tokens.indices.contains(tokens.index(after: index))
        else { return nil }
        return tokens[tokens.index(after: index)].lowercased()
    }
}
