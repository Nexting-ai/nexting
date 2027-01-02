import SwiftUI
import UIKit

enum ComposerCapsuleGlass {
    static let cornerRadius: CGFloat = 14
    static let placeholder = UIColor { $0.userInterfaceStyle == .dark
        ? UIColor(red: 212/255, green: 215/255, blue: 220/255, alpha: 1) : .darkGray }
    static let toolInk = UIColor { $0.userInterfaceStyle == .dark
        ? UIColor(red: 209/255, green: 214/255, blue: 219/255, alpha: 1) : .label }
    static let microphone = UIColor { $0.userInterfaceStyle == .dark
        ? UIColor(red: 184/255, green: 190/255, blue: 198/255, alpha: 1) : .darkGray }
    static let stopInk = UIColor { $0.userInterfaceStyle == .dark
        ? UIColor(red: 238/255, green: 170/255, blue: 161/255, alpha: 1)
        : UIColor(red: 0.63, green: 0.23, blue: 0.18, alpha: 1) }

    /// Template ink keeps both the low-opacity plate and the solid stop mark
    /// inside the existing action button's touch target.
    static let stopImage = UIGraphicsImageRenderer(size: CGSize(width: 32, height: 32)).image { _ in
        UIColor.black.withAlphaComponent(0.09).setFill()
        UIBezierPath(roundedRect: CGRect(x: 0, y: 0, width: 32, height: 32), cornerRadius: 9).fill()
        UIColor.black.setFill()
        UIBezierPath(roundedRect: CGRect(x: 9, y: 9, width: 14, height: 14), cornerRadius: 2).fill()
    }.withRenderingMode(.alwaysTemplate)

    static func install(in capsule: UIView) {
        let surface = GraphiteSurface(frame: capsule.bounds)
        surface.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        capsule.insertSubview(surface, at: 0)
    }

    private final class GraphiteSurface: UIView {
        override class var layerClass: AnyClass { CAGradientLayer.self }
        private var editorFocused = false
        override init(frame: CGRect) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
            accessibilityElementsHidden = true
            layer.cornerCurve = .continuous
            layer.cornerRadius = ComposerCapsuleGlass.cornerRadius
            layer.masksToBounds = true
            let gradient = layer as! CAGradientLayer
            gradient.startPoint = .zero
            gradient.endPoint = CGPoint(x: 1, y: 1)
            registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: GraphiteSurface, _) in view.refresh() }
            for name in [UITextView.textDidBeginEditingNotification, UITextView.textDidEndEditingNotification] {
                NotificationCenter.default.addObserver(self, selector: #selector(editingChanged(_:)), name: name, object: nil)
            }
            NotificationCenter.default.addObserver(self, selector: #selector(refresh), name: UIAccessibility.reduceTransparencyStatusDidChangeNotification, object: nil)
            refresh()
        }
        required init?(coder: NSCoder) { nil }
        @objc private func editingChanged(_ note: Notification) {
            guard let editor = note.object as? UITextView, let capsule = superview, editor.isDescendant(of: capsule) else { return }
            editorFocused = note.name == UITextView.textDidBeginEditingNotification
            refresh()
        }
        @objc private func refresh() {
            let dark = traitCollection.userInterfaceStyle == .dark
            let stops: [(CGFloat, CGFloat, CGFloat)] = dark
                ? (editorFocused ? [(73,76,82), (55,59,67)] : [(65,68,75), (51,55,62)])
                : (editorFocused ? [(255,255,255), (239,242,245)] : [(249,250,251), (232,235,239)])
            let solid = UIAccessibility.isReduceTransparencyEnabled || editorFocused
            (layer as! CAGradientLayer).colors = stops.enumerated().map { index, rgb in
                UIColor(red: rgb.0/255, green: rgb.1/255, blue: rgb.2/255,
                        alpha: solid ? 1 : (index == 0 ? 0.96 : 0.95)).cgColor
            }
        }
    }
}
