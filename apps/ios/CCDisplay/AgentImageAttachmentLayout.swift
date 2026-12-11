import UIKit

/// Shared outer alignment for CC/Codex image rows. The caller owns picture
/// sizing, vertical flow, decoding and taps; these constraints only place the
/// bounded attachment group on the sender's side of the paper.
@MainActor
final class AgentImageAttachmentLayout {
    private let caption: UILabel
    private let leading: [NSLayoutConstraint]
    private let trailing: [NSLayoutConstraint]
    private var userImage: Bool?

    init(container: UIView, picture: UIView, previews: [UIView], caption: UILabel) {
        self.caption = caption
        leading = previews.map { $0.leadingAnchor.constraint(equalTo: container.leadingAnchor) }
            + [caption.leadingAnchor.constraint(equalTo: container.leadingAnchor)]
        trailing = previews.map { $0.trailingAnchor.constraint(equalTo: container.trailingAnchor) }
            + [caption.trailingAnchor.constraint(equalTo: container.trailingAnchor),
               caption.leadingAnchor.constraint(greaterThanOrEqualTo: picture.leadingAnchor)]
        NSLayoutConstraint.activate(previews.flatMap {
            [$0.leadingAnchor.constraint(greaterThanOrEqualTo: container.leadingAnchor),
             $0.trailingAnchor.constraint(lessThanOrEqualTo: container.trailingAnchor)]
        } + [caption.leadingAnchor.constraint(greaterThanOrEqualTo: container.leadingAnchor),
             caption.trailingAnchor.constraint(lessThanOrEqualTo: container.trailingAnchor)])
        apply(isUserImage: false)
    }

    func apply(isUserImage: Bool) {
        guard userImage != isUserImage else { return }
        userImage = isUserImage
        NSLayoutConstraint.deactivate(isUserImage ? leading : trailing)
        NSLayoutConstraint.activate(isUserImage ? trailing : leading)
        caption.textAlignment = isUserImage ? .right : .natural
        caption.lineBreakMode = isUserImage ? .byTruncatingMiddle : .byTruncatingTail
    }
}
