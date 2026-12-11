import SwiftUI

// The pairing illustration is drawn locally. Even the scan motif is decorative
// and never contains an invitation or a machine identifier.
struct PairingArtwork: View {
    let showsScanner: Bool

    var body: some View {
        Canvas { context, size in
            let scale = min(size.width / 270, size.height / 174)
            var scene = context
            scene.translateBy(x: (size.width - 270 * scale) / 2, y: (size.height - 174 * scale) / 2)
            scene.scaleBy(x: scale, y: scale)

            let ink = Color(red: 0.14, green: 0.13, blue: 0.14)
            let signal = Color(red: 1, green: 0.38, blue: 0.26)
            let laptop = CGAffineTransform(a: 1, b: 0.13, c: -0.06, d: 1, tx: 52, ty: 13)
            let deck = CGAffineTransform(a: 1, b: 0.13, c: -0.8, d: 0.61, tx: 47, ty: 103)
            let phone = CGAffineTransform(a: 0.9, b: -0.22, c: 0.12, d: 0.94, tx: 184, ty: 74)

            func panel(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, _ r: CGFloat,
                       on plane: CGAffineTransform) -> Path {
                Path(roundedRect: CGRect(x: x, y: y, width: w, height: h), cornerRadius: r)
                    .applying(plane)
            }

            func fill(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, _ radius: CGFloat,
                      on plane: CGAffineTransform, with color: Color) {
                scene.fill(panel(x, y, w, h, radius, on: plane), with: .color(color))
            }

            func metal(_ shape: Path, from top: CGPoint, to bottom: CGPoint) {
                scene.fill(shape, with: .linearGradient(Gradient(colors: [
                    Color(white: 0.99), Color(white: 0.84), Color(white: 0.68)
                ]), startPoint: top, endPoint: bottom))
                scene.stroke(shape, with: .color(ink.opacity(0.65)), lineWidth: 1.05)
            }

            scene.drawLayer { shadow in
                shadow.addFilter(.blur(radius: 6))
                shadow.fill(Path(ellipseIn: CGRect(x: 21, y: 135, width: 215, height: 14)), with: .color(ink.opacity(0.23)))
            }

            fill(2, -2, 133, 92, 7, on: laptop, with: Color(white: 0.46))
            metal(panel(0, 0, 133, 92, 7, on: laptop), from: CGPoint(x: 61, y: 16), to: CGPoint(x: 170, y: 112))
            fill(5, 5, 123, 78, 4, on: laptop, with: ink)
            fill(10, 11, 113, 1, 0, on: laptop, with: .white.opacity(0.13))
            let cells = showsScanner
                ? ["1100011", "1000001", "0000000", "0111110", "0000000", "1000001", "1100011"]
                : ["1100001", "1110001", "1111001", "1101101", "1100111", "1100011", "1100001"]
            for (row, line) in cells.enumerated() {
                for (column, bit) in line.enumerated() where bit == "1" {
                    fill(45 + CGFloat(column) * 6, 19 + CGFloat(row) * 6, 5.2, 5.2, 0.6,
                         on: laptop, with: signal)
                }
            }
            fill(55, 72, 23, 1.3, 0.65, on: laptop, with: Color(white: 0.47))
            fill(0, 4, 134, 40, 5, on: deck, with: Color(white: 0.48))
            metal(panel(0, 0, 134, 40, 5, on: deck), from: CGPoint(x: 47, y: 105), to: CGPoint(x: 143, y: 151))
            for row in 0..<3 {
                for key in 0..<12 {
                    fill(9 + CGFloat(key) * 9.6, 5 + CGFloat(row) * 5.2, 8.1, 3.9, 1, on: deck,
                         with: row == 0 && key == 0 ? signal : Color(white: 0.32))
                }
            }
            scene.stroke(panel(48, 24, 39, 11, 2, on: deck), with: .color(ink.opacity(0.45)), lineWidth: 0.65)

            fill(2, 1, 42, 79, 7, on: phone, with: Color(white: 0.41))
            metal(panel(0, 0, 42, 79, 7, on: phone), from: CGPoint(x: 184, y: 72), to: CGPoint(x: 224, y: 147))
            fill(3, 3, 36, 73, 5, on: phone, with: ink)
            fill(15, 6, 11, 2, 1, on: phone, with: Color(white: 0.4))
            if showsScanner {
                scene.stroke(panel(9, 27, 24, 24, 4, on: phone), with: .color(.white.opacity(0.85)), lineWidth: 1)
                fill(7, 40, 28, 2, 1, on: phone, with: signal)
            } else {
                fill(8, 25, 23, 9, 3, on: phone, with: signal)
                fill(14, 38, 20, 8, 3, on: phone, with: Color(white: 0.7))
                fill(8, 50, 14, 6, 2, on: phone, with: Color(white: 0.41))
            }
            fill(16, 71, 10, 1.5, 0.75, on: phone, with: Color(white: 0.75))
        }
        .aspectRatio(270 / 174, contentMode: .fit)
        .accessibilityHidden(true)
    }
}
