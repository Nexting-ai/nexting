import UIKit

/// CC-owned copy; no other engine's lifecycle or permission actions are reused.
enum CCSubagentCopy {
    static var task: String { L10n.isZh ? "后台任务" : "Background task" }
    static var unavailable: String { L10n.isZh ? "暂时无法读取任务记录。请检查电脑连接后重试。" : "Unable to read activity. Check the computer connection and retry." }
    static func status(_ status: CCSubagentStatus, observing: Bool) -> String {
        switch status {
        // `observing` only drives the spinner; the label stays the plain lifecycle word.
        case .running: return L10n.isZh ? "运行中" : "Running"
        case .completed: return L10n.isZh ? "已完成" : "Completed"
        case .failed: return L10n.isZh ? "失败" : "Failed"
        case .killed: return L10n.isZh ? "已终止" : "Stopped"
        case .cancelled: return L10n.isZh ? "已取消" : "Cancelled"
        }
    }
}

/// Same Agent disclosure before and after a trustworthy summary arrives. The
/// parent collection owns expansion and starts I/O only from explicit actions.
final class CCSubagentCell: CCBaseCell {
    static let reuseId = "CCSubagentCell"
    private let titleLabel = UILabel()
    private let statusLabel = UILabel()
    private let bullet = UILabel()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let chevron = UIImageView()
    private let headerButton = UIButton(type: .system)
    private let body = CCTranscriptTextView()
    private let message = UILabel()
    private let details = UIStackView()
    private let controls = UIStackView()
    private let previous = UIButton(type: .system)
    private let nextButton = UIButton(type: .system)
    private let refresh = UIButton(type: .system)
    private let progress = UIActivityIndicatorView(style: .medium)
    private var toggle: (() -> Void)?
    private var action: ((CCSubagentInlineAction) -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        bullet.text = "●"; bullet.textColor = CCTermUI.tan
        spinner.hidesWhenStopped = true
        let mark = UIView()
        for v in [bullet, spinner] {
            v.translatesAutoresizingMaskIntoConstraints = false
            mark.addSubview(v)
            NSLayoutConstraint.activate([
                v.centerXAnchor.constraint(equalTo: mark.centerXAnchor),
                v.centerYAnchor.constraint(equalTo: mark.centerYAnchor),
            ])
        }
        mark.widthAnchor.constraint(equalToConstant: 12).isActive = true
        mark.heightAnchor.constraint(equalToConstant: 20).isActive = true
        spinner.transform = CGAffineTransform(scaleX: 0.65, y: 0.65)
        chevron.contentMode = .scaleAspectFit; chevron.tintColor = CCTermUI.dim
        chevron.widthAnchor.constraint(equalToConstant: 10).isActive = true
        chevron.heightAnchor.constraint(equalToConstant: 18).isActive = true
        let title = UIStackView(arrangedSubviews: [mark, titleLabel, chevron])
        title.alignment = .top; title.spacing = 7
        title.translatesAutoresizingMaskIntoConstraints = false
        let header = UIView()
        header.addSubview(title)
        headerButton.translatesAutoresizingMaskIntoConstraints = false
        header.addSubview(headerButton)
        headerButton.addTarget(self, action: #selector(tapped), for: .touchUpInside)
        NSLayoutConstraint.activate([
            title.topAnchor.constraint(equalTo: header.topAnchor),
            title.bottomAnchor.constraint(equalTo: header.bottomAnchor),
            title.leadingAnchor.constraint(equalTo: header.leadingAnchor),
            title.trailingAnchor.constraint(equalTo: header.trailingAnchor),
            headerButton.topAnchor.constraint(equalTo: header.topAnchor),
            headerButton.bottomAnchor.constraint(equalTo: header.bottomAnchor),
            headerButton.leadingAnchor.constraint(equalTo: header.leadingAnchor),
            headerButton.trailingAnchor.constraint(equalTo: header.trailingAnchor),
        ])
        statusLabel.numberOfLines = 0
        body.configureTranscriptDefaults()
        body.dataDetectorTypes = []
        // Native selection/copy only. Do not open the parent's unowned reader
        // sheet with child content that could outlive an ownership change.
        body.onSelectText = nil
        message.numberOfLines = 0
        details.axis = .vertical; details.spacing = 8
        details.isLayoutMarginsRelativeArrangement = true
        details.layoutMargins = UIEdgeInsets(top: 6, left: 19, bottom: 0, right: 0)
        details.addArrangedSubview(body); details.addArrangedSubview(message)
        previous.addTarget(self, action: #selector(previousTapped), for: .touchUpInside)
        nextButton.addTarget(self, action: #selector(nextTapped), for: .touchUpInside)
        refresh.addTarget(self, action: #selector(refreshTapped), for: .touchUpInside)
        controls.axis = .horizontal; controls.spacing = 12; controls.alignment = .center
        [previous, nextButton, UIView(), progress, refresh].forEach { controls.addArrangedSubview($0) }
        details.addArrangedSubview(controls)
        let stack = UIStackView(arrangedSubviews: [header, statusLabel, details])
        stack.axis = .vertical; stack.spacing = 3
        stack.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: contentView.topAnchor),
            stack.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
            stack.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
        ])
    }
    required init?(coder: NSCoder) { fatalError() }

    func configure(card: CCSubagentCardState?, title: String, invoking: Bool,
                   observing: Bool, expanded: Bool, detail: CCSubagentInlineContent,
                   toggle: @escaping () -> Void, action: @escaping (CCSubagentInlineAction) -> Void) {
        self.toggle = toggle; self.action = action
        let text = NSMutableAttributedString(string: "Agent", attributes: [
            .font: ChatPaperTypography.mono(13, weight: .bold), .foregroundColor: CCTermUI.fgBright])
        text.append(NSAttributedString(string: "(\(title.isEmpty ? CCSubagentCopy.task : title))", attributes: [
            .font: ChatPaperTypography.mono(12.5), .foregroundColor: CCTermUI.dim]))
        titleLabel.attributedText = text
        titleLabel.numberOfLines = expanded ? 2 : 1
        titleLabel.lineBreakMode = expanded ? .byWordWrapping : .byTruncatingTail
        bullet.font = ChatPaperTypography.system(11)
        let running = card.map { $0.showsSpinner && observing } ?? invoking
        bullet.isHidden = running
        if running { spinner.startAnimating() } else { spinner.stopAnimating() }
        var status = card.map { CCSubagentCopy.status($0.status, observing: observing) }
            ?? (invoking ? (L10n.isZh ? "正在调用" : "Invoking")
                         : (L10n.isZh ? "任务状态未同步" : "Task status unavailable"))
        if let reason = card?.failure?.redactedReason, !reason.isEmpty { status += " · " + reason }
        statusLabel.numberOfLines = expanded ? 2 : 1
        statusLabel.lineBreakMode = .byTruncatingTail
        statusLabel.text = "  └ " + status
        statusLabel.font = ChatPaperTypography.mono(12)
        statusLabel.textColor = card?.status == .failed ? CCTermUI.red : CCTermUI.dim
        chevron.image = UIImage(lucide: expanded ? "chevron.down" : "chevron.right")
        headerButton.accessibilityLabel = "Agent: \(title)"
        headerButton.accessibilityValue = status + " · " + (expanded
            ? (L10n.isZh ? "已展开" : "Expanded") : (L10n.isZh ? "已收起" : "Collapsed"))
        headerButton.accessibilityHint = expanded ? (L10n.isZh ? "收起任务详情" : "Collapse task details")
            : (L10n.isZh ? "展开任务详情" : "Expand task details")
        details.isHidden = !expanded
        body.font = ChatPaperTypography.mono(12.5)
        body.textColor = CCTermUI.fgBright
        body.text = expanded ? detail.text : nil
        body.isHidden = detail.text.isEmpty
        message.text = detail.message
        message.font = ChatPaperTypography.mono(12)
        message.textColor = CCTermUI.dim
        message.isHidden = detail.message == nil
        previous.setTitle(L10n.isZh ? "上一段" : "Previous", for: .normal)
        nextButton.setTitle(L10n.isZh ? "下一段" : "Next", for: .normal)
        refresh.setTitle(detail.message == nil ? (L10n.isZh ? "刷新" : "Refresh")
                         : (L10n.isZh ? "重试" : "Retry"), for: .normal)
        for button in [previous, nextButton, refresh] {
            button.titleLabel?.font = ChatPaperTypography.system(12)
            button.isEnabled = !detail.loading
        }
        previous.isHidden = !detail.previous; nextButton.isHidden = !detail.next
        refresh.isHidden = !detail.refresh
        progress.hidesWhenStopped = true
        if expanded && detail.loading { progress.startAnimating() } else { progress.stopAnimating() }
        controls.isHidden = !detail.previous && !detail.next && !detail.refresh && !detail.loading
    }
    @objc private func tapped() { toggle?() }
    @objc private func previousTapped() { action?(.previous) }
    @objc private func nextTapped() { action?(.next) }
    @objc private func refreshTapped() { action?(.refresh) }
    override func prepareForReuse() {
        super.prepareForReuse()
        spinner.stopAnimating(); progress.stopAnimating()
        body.text = nil; toggle = nil; action = nil
    }
}

/// One bounded remote page and a bounded visible text slice. Disclosure belongs
/// to the transcript, not to network state or this reader's lifetime.
struct CCSubagentInlineContent: Equatable {
    var text = ""
    var message: String?
    var loading = false
    var previous = false
    var next = false
    var refresh = false
}

enum CCSubagentInlineAction { case previous, next, refresh }

@MainActor
final class CCSubagentInlineReader {
    typealias Loader = (CCSubagentSummary, Int) async throws -> CCSubagentTranscriptPage
    var onChange: ((CCSubagentInlineContent) -> Void)?
    private(set) var content = CCSubagentInlineContent()
    private var source: String
    private var card: CCSubagentCardState?
    private let load: Loader
    private var request: Task<Void, Never>?
    private var requestID = UUID()
    private var starts = [0]
    private var retryStarts: [Int]?
    private var nextIndex: Int?
    private var activity = ""
    private var slices: [String] = []
    private var slice = 0
    private var attempted = false
    private var active = false

    init(source: String, load: @escaping Loader) {
        self.source = source
        self.load = load
        rebuild()
    }
    deinit { request?.cancel() }

    /// Preserve every character, including blank lines, while bounding both
    /// wrapped prose and newline-heavy output below the cell height ceiling.
    static func slices(_ text: String) -> [String] {
        var result: [String] = []
        var part = "", count = 0, lines = 0
        for character in text {
            part.append(character); count += 1
            if character.isNewline { lines += 1 }
            if count >= 1200 || lines >= 48 {
                result.append(part); part = ""; count = 0; lines = 0
            }
        }
        if !part.isEmpty { result.append(part) }
        return result.isEmpty ? [""] : result
    }

    func update(source: String, card: CCSubagentCardState?) {
        let changedSource = source != self.source || self.card?.failure != card?.failure
        let becameAvailable = self.card?.detailAvailable != true && card?.detailAvailable == true
        let identityChanged = self.card?.childHandle != card?.childHandle
            || self.card?.parentHandle != card?.parentHandle
            || self.card?.cardAnchor != card?.cardAnchor
            || self.card?.generation != card?.generation
            || self.card?.resetEpoch != card?.resetEpoch
        self.source = source
        self.card = card
        if identityChanged {
            cancel()
            content.message = nil
            activity = ""; attempted = false; starts = [0]; nextIndex = nil; retryStarts = nil
            // Keep the user's local source slice when the first summary arrives.
            rebuild()
        } else if changedSource { rebuild() }
        if becameAvailable { attempted = false }
        content.refresh = card != nil
        if active && !attempted && request == nil { fetch(starts: [0]) }
        publish()
    }

    func setActive(_ value: Bool) {
        active = value
        if value && !attempted { fetch(starts: starts) }
        if !value { cancel() }
    }
    func cancel() {
        requestID = UUID()
        if request != nil { attempted = false }
        request?.cancel(); request = nil
        content.loading = false
        publish()
    }
    func clear() {
        active = false; cancel()
        source = ""; activity = ""; slices = [""]; slice = 0
        card = nil; attempted = false; starts = [0]; nextIndex = nil; retryStarts = nil
        content = CCSubagentInlineContent()
        publish()
    }
    func perform(_ action: CCSubagentInlineAction) {
        guard request == nil else { return }
        switch action {
        case .previous:
            if slice > 0 { slice -= 1; publish() }
            else if starts.count > 1 { fetch(starts: Array(starts.dropLast()), lastSlice: true) }
        case .next:
            if slice + 1 < slices.count { slice += 1; publish() }
            else if let nextIndex { fetch(starts: starts + [nextIndex]) }
        case .refresh: fetch(starts: retryStarts ?? starts)
        }
    }
    private func rebuild() {
        let text = (starts.count == 1 ? source : "")
            + (activity.isEmpty ? "" : "\n\n" + activity)
            + (card?.failure?.redactedReason.map { "\n\n" + $0 } ?? "")
        slices = Self.slices(text)
        slice = min(slice, slices.count - 1)
    }
    private func publish() {
        content.text = slices[slice]
        content.previous = slice > 0 || starts.count > 1
        content.next = slice + 1 < slices.count || nextIndex != nil
        content.refresh = card != nil
        onChange?(content)
    }
    private func fetch(starts requested: [Int], lastSlice: Bool = false) {
        guard active, request == nil, let card else { return }
        attempted = true
        guard card.detailAvailable, card.identityState == .authoritative else {
            content.message = L10n.isZh ? "任务记录暂未就绪，可稍后刷新。" : "Activity is not available yet. Refresh later."
            publish(); return
        }
        let id = UUID(); requestID = id
        retryStarts = requested
        content.loading = true; content.message = nil
        publish()
        request = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if self.requestID == id {
                    self.request = nil; self.content.loading = false; self.publish()
                }
            }
            do {
                let page = try await self.load(card.summary, requested.last ?? 0)
                try Task.checkCancellation()
                guard self.requestID == id, self.active else { return }
                let sameGeneration = page.generation == card.generation && page.resetEpoch == card.resetEpoch
                let retainedSlice = sameGeneration && self.starts == requested ? self.slice : 0
                self.starts = sameGeneration ? requested : [page.startIndex]
                self.starts[self.starts.count - 1] = page.startIndex
                self.activity = page.entries.map(CCSubagentPresentation.readableText).joined(separator: "\n\n")
                let end = page.entries.last.map { $0.absoluteIndex + 1 } ?? page.startIndex
                self.nextIndex = end > page.startIndex && end < page.total ? end : nil
                self.retryStarts = nil
                self.card?.generation = page.generation
                self.card?.resetEpoch = page.resetEpoch
                self.slice = retainedSlice; self.rebuild()
                if lastSlice && sameGeneration { self.slice = self.slices.count - 1 }
                self.content.message = page.entries.isEmpty
                    ? (L10n.isZh ? "暂时没有任务记录。" : "No activity recorded yet.") : nil
            } catch is CancellationError { return }
            catch {
                guard self.requestID == id else { return }
                self.content.message = CCSubagentCopy.unavailable
            }
        }
    }
}
