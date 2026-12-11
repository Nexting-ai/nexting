import UIKit

/// Highlightr supplies fixed ink for its Github and One Light themes. Store
/// dynamic ink on the attributed runs so cached text can repaint in place.
enum MarkdownSyntaxPalette {
    private static let darkColors: [UInt32: UInt32] = [
        0x333333: 0xE8E9EC, 0x383A42: 0xE8E9EC,
        0x969896: 0xA8AEB8, 0xA0A1A7: 0xA8AEB8,
        0x0086B3: 0x8BC9E0, 0x0184BB: 0x8BC9E0,
        0x183691: 0xA3D7AE, 0x50A14F: 0xA3D7AE,
        0x795DA3: 0xC7B4FD, 0xA626A4: 0xE2A5E1,
        0xA71D5D: 0xEFA1C7, 0xE45649: 0xFFAAA2,
        0x4078F2: 0x9BBCF4, 0xC8C8FA: 0xC7B4FD,
        0xED6A43: 0xF2B290, 0x986801: 0xE2BC75, 0xC18401: 0xE2BC75,
    ]

    static func adapt(_ text: NSMutableAttributedString) {
        text.enumerateAttribute(.foregroundColor, in: NSRange(location: 0, length: text.length)) { value, range, _ in
            guard let color = value as? UIColor else { return }
            var r: CGFloat = 0
            var g: CGFloat = 0
            var b: CGFloat = 0
            var alpha: CGFloat = 0
            guard color.getRed(&r, green: &g, blue: &b, alpha: &alpha),
                  [r, g, b].allSatisfy({ (0...1).contains($0) }) else { return }
            let rgb = (UInt32((r * 255).rounded()) << 16)
                | (UInt32((g * 255).rounded()) << 8) | UInt32((b * 255).rounded())
            text.addAttribute(.foregroundColor, value: NextingTheme.adaptiveUIColor(
                rgb, darkColors[rgb] ?? 0xE8E9EC, lightAlpha: alpha, darkAlpha: alpha
            ), range: range)
        }
    }
}
