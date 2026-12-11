import Foundation

/// The destination's receipt is independent of the agent's execution result.
struct OutgoingMessageReceipt: Equatable {
    let sentAt: Date?
    let confirmed: Bool

    var showsCheck: Bool { confirmed }
    var isVisible: Bool { sentAt != nil || showsCheck }

    static func sourceDate(_ timestamp: String?) -> Date? {
        guard let timestamp else { return nil }
        return (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(timestamp))
            ?? (try? Date.ISO8601FormatStyle().parse(timestamp))
    }

    static func sourceMilliseconds(_ timestamp: Double?) -> Date? {
        guard let timestamp, timestamp.isFinite, timestamp > 0 else { return nil }
        return Date(timeIntervalSince1970: timestamp / 1000)
    }
}

#if canImport(UIKit)
import UIKit

private final class OutgoingMessageReceiptSpace: NSTextAttachment {}

/// Reserves a single inline slot in the rendered text so the stamp hugs the
/// bottom trailing corner even when the last line would otherwise run underneath it.
/// Install once on each text view and call after assigning its message text.
final class OutgoingMessageReceiptView: UILabel {
    /// Green, bare stroke: 「sent and received」 at a glance, no badge around it.
    private static let checkColor = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0x7F / 255.0, green: 0xD4 / 255.0, blue: 0x9B / 255.0, alpha: 1)
            : UIColor(red: 0x13 / 255.0, green: 0x7B / 255.0, blue: 0x35 / 255.0, alpha: 1)
    }
    private static let transparentPixel = UIGraphicsImageRenderer(size: CGSize(width: 1, height: 1)).image { _ in }
    private var trailing: NSLayoutConstraint?
    private var bottom: NSLayoutConstraint?

    func update(_ receipt: OutgoingMessageReceipt?, in view: UITextView) {
        update(receipt)
        if superview == nil {
            translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(self)
            trailing = trailingAnchor.constraint(equalTo: view.frameLayoutGuide.trailingAnchor)
            bottom = bottomAnchor.constraint(equalTo: view.frameLayoutGuide.bottomAnchor)
            NSLayoutConstraint.activate([trailing, bottom].compactMap { $0 })
        }
        trailing?.constant = -view.textContainerInset.right - view.textContainer.lineFragmentPadding
        bottom?.constant = -view.textContainerInset.bottom
        if !isHidden, let body = view.attributedText {
            view.attributedText = reservingSpace(in: body)
        }
        view.accessibilityHint = accessibilityLabel
    }

    func update(_ receipt: OutgoingMessageReceipt?, in label: UILabel) {
        update(receipt)
        if superview == nil {
            translatesAutoresizingMaskIntoConstraints = false
            label.addSubview(self)
            NSLayoutConstraint.activate([
                trailingAnchor.constraint(equalTo: label.trailingAnchor),
                bottomAnchor.constraint(equalTo: label.bottomAnchor),
            ])
        }
        if !isHidden, let body = label.attributedText {
            label.attributedText = reservingSpace(in: body)
            label.accessibilityLabel = [body.string, accessibilityLabel ?? ""].filter { !$0.isEmpty }.joined(separator: ", ")
        } else {
            label.accessibilityLabel = nil
        }
    }

    func update(_ receipt: OutgoingMessageReceipt?) {
        isHidden = receipt?.isVisible != true
        isAccessibilityElement = !isHidden
        guard let receipt, receipt.isVisible else {
            attributedText = nil
            accessibilityLabel = nil
            return
        }
        let time = receipt.sentAt.map(Self.timeFormatter.string(from:)) ?? ""
        let size = ChatPaperTypography.spacing(11)
        let labelFont = UIFont.monospacedDigitSystemFont(ofSize: size, weight: .medium)
        font = labelFont
        let value = NSMutableAttributedString(string: time, attributes: [.font: labelFont, .foregroundColor: UIColor.secondaryLabel])
        if receipt.showsCheck {
            let mark = NSTextAttachment()
            let config = UIImage.SymbolConfiguration(pointSize: size - 1, weight: .semibold)
            mark.image = UIImage(systemName: "checkmark", withConfiguration: config)?
                .withTintColor(Self.checkColor.resolvedColor(with: traitCollection), renderingMode: .alwaysOriginal)
            mark.bounds = CGRect(x: 0, y: 0, width: size, height: size - 1)
            if !time.isEmpty { value.append(NSAttributedString(string: "\u{2009} ")) }
            value.append(NSAttributedString(attachment: mark))
        }
        attributedText = value
        let status = receipt.showsCheck ? (L10n.isZh ? "发送已确认" : "Send confirmed") : ""
        accessibilityLabel = [time, status].filter { !$0.isEmpty }.joined(separator: ", ")
    }

    func reservingSpace(in body: NSAttributedString) -> NSAttributedString {
        guard !isHidden else { return body }
        let slot = OutgoingMessageReceiptSpace()
        slot.image = Self.transparentPixel
        slot.bounds = CGRect(x: 0, y: 0, width: ceil(intrinsicContentSize.width) + 8, height: font.lineHeight)
        let result = NSMutableAttributedString(attributedString: body)
        result.append(NSAttributedString(attachment: slot))
        return result
    }

    /// UIKit normally copies every selected character, including text attachments.
    /// The trailing layout slot must never be included in message text.
    static func copySelectedTextIfNeeded(in view: UITextView) -> Bool {
        guard let body = view.attributedText, body.length > 0,
              body.attribute(.attachment, at: body.length - 1, effectiveRange: nil) is OutgoingMessageReceiptSpace,
              view.selectedRange.location != NSNotFound, view.selectedRange.length > 0,
              NSMaxRange(view.selectedRange) == body.length else { return false }
        let range = NSIntersectionRange(view.selectedRange, NSRange(location: 0, length: body.length - 1))
        if range.length > 0 { UIPasteboard.general.string = (body.string as NSString).substring(with: range) }
        return true
    }

    private static let timeFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = .autoupdatingCurrent
        formatter.dateFormat = "HH:mm"
        return formatter
    }()
}

#endif
