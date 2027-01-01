import Foundation

/// Locale resolution shared by the Mac helper and the remote packages.
public enum NextingLocale {
    public static let preferenceKey = RemoteProductIdentity.languagePreferenceKey

    public static func legacyLanguage(chinese: Bool) -> String {
        chinese ? "zh-Hans" : defaultLocale
    }

    public static func match(_ requested: String?) -> String? {
        candidates(requested).first
    }

    public static func resolve(_ preference: String?, preferredLanguages: [String] = Locale.preferredLanguages) -> String {
        match(preference) ?? preferredLanguages.lazy.compactMap(match).first ?? defaultLocale
    }

    private static let supportedByTag = Dictionary(uniqueKeysWithValues: supportedLocales.map { ($0.lowercased(), $0) })
    private static let fallbacksByTag = Dictionary(uniqueKeysWithValues: fallbackChains.map { ($0.key.lowercased(), $0.value) })

    static func fallbackChain(_ requested: String) -> [String] {
        let available = candidates(requested)
        return available.contains(defaultLocale) ? available : available + [defaultLocale]
    }

    private static func candidates(_ requested: String?) -> [String] {
        guard let requested, requested.utf8.count <= 255 else { return [] }
        let tag = requested.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "_", with: "-")
        guard tag.range(of: #"^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$"#, options: .regularExpression) != nil else { return [] }
        var canonical = Locale.canonicalLanguageIdentifier(from: tag).replacingOccurrences(of: "_", with: "-").lowercased()
        var locales: [String] = []
        var seen: Set<String> = []
        while !canonical.isEmpty {
            if let supported = supportedByTag[canonical], seen.insert(supported).inserted { locales.append(supported) }
            for fallback in fallbacksByTag[canonical] ?? [] where seen.insert(fallback).inserted {
                locales.append(fallback)
            }
            guard let separator = canonical.lastIndex(of: "-") else { break }
            canonical.removeSubrange(separator...)
        }
        return locales
    }
}

/// Generated catalogs use a typed key at their boundary and a shared message lookup here.
public struct NextingStringCatalog: Sendable {
    private let translations: [String: [String: String]]

    public init(_ translations: [String: [String: String]]) {
        self.translations = translations
    }

    public func text(_ key: String, locale: String, params: [String: String]) -> String {
        let template = NextingLocale.fallbackChain(locale).lazy.compactMap { translations[$0]?[key] }.first ?? key
        guard !params.isEmpty else { return template }
        return template.replacing(#/\{([A-Za-z_][A-Za-z0-9_]*)\}/#) { match in
            params[String(match.1)] ?? String(match.0)
        }
    }
}
