import UIKit

enum NextingUserBubbleStyle {
    static let fill = NextingTheme.adaptiveUIColor(0xEDEEF1, 0x343944)
    /// Extra room above a user row, so each question opens a new round.
    static var topGap: CGFloat { ChatPaperTypography.spacing(10) }
    static var font: UIFont { ChatPaperTypography.system(16) }
}

@MainActor
private enum NextingBorderAssociation {
    static var key: UInt8 = 0
}

extension UIView {
    /// A layer holds a resolved CGColor, so refresh it when its owner changes traits.
    func nextingBorderColor(_ color: UIColor) {
        if objc_getAssociatedObject(self, &NextingBorderAssociation.key) == nil {
            registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: UIView, _: UITraitCollection) in
                guard let color = objc_getAssociatedObject(view, &NextingBorderAssociation.key) as? UIColor else { return }
                view.layer.borderColor = color.resolvedColor(with: view.traitCollection).cgColor
            }
        }
        objc_setAssociatedObject(self, &NextingBorderAssociation.key, color, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        layer.borderColor = color.resolvedColor(with: traitCollection).cgColor
    }
}
