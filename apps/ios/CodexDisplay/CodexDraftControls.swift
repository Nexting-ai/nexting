import SwiftUI

/// These are write destinations, not defaults. A new page starts without one.
enum CodexDraftDestination: String, CaseIterable {
    case bridge = "desktop_app"
    case terminal = "managed_pty"

    static let createPath = "/api/v1/codex/create-turn/explicit-host"

    func title(zh: Bool) -> String {
        switch self {
        case .bridge: zh ? "Codex 桥接" : "Codex bridge"
        case .terminal: zh ? "Nexting 终端" : "Nexting terminal"
        }
    }

    func detail(zh: Bool) -> String {
        switch self {
        case .bridge: zh ? "官方 App 可回复" : "Reply in Codex"
        case .terminal: zh ? "官方 App 只读" : "Codex is read-only"
        }
    }

    static func hint(_ destination: Self?, zh: Bool) -> String {
        switch destination {
        case nil: zh ? "选好托管位置，发送第一条消息即可创建会话。" : "Choose a host, then send the first message to create the session."
        case .bridge: zh ? "回到电脑后，可以在 Codex App 里接着聊。" : "Continue the conversation in the Codex app on your computer."
        case .terminal: zh ? "终端运行时，手机可回复，电脑端 Codex 只读。" : "While the terminal is open, reply on your phone. The Codex app is read-only."
        }
    }
}

private struct DraftStars: View {
    let faint: Bool
    var body: some View {
        Canvas { context, size in
            let count = max(1, Int(size.width / 7))
            for i in 0..<count {
                let x = (CGFloat(i) + 0.5) * size.width / CGFloat(count)
                let y = size.height * (0.12 + 0.76 * CGFloat((i * 41 + i * i * 3) % 71) / 71)
                if faint && min(x, size.width - x) > size.width * 0.14 { continue }
                let color = faint ? Color.indigo.opacity(0.22) : Color.white.opacity(0.45 + Double(i % 5) / 10)
                if i % 9 == 1 {
                    var star = Path()
                    for j in 0..<8 {
                        let t = CGFloat(j) * .pi / 4
                        let radius: CGFloat = j.isMultiple(of: 2) ? 3 : 0.95
                        let point = CGPoint(x: x + radius * cos(t), y: y + radius * sin(t))
                        if j == 0 { star.move(to: point) } else { star.addLine(to: point) }
                    }
                    star.closeSubpath()
                    context.fill(star, with: .color(color))
                } else {
                    let d = CGFloat((i * 7) % 5) / 3 + 1.1
                    context.fill(Path(ellipseIn: CGRect(x: x-d/2, y: y-d/2, width: d, height: d)), with: .color(color))
                }
            }
        }.allowsHitTesting(false).accessibilityHidden(true)
    }
}

struct CodexHostPicker: View {
    let selection: CodexDraftDestination?
    var terminalAvailable = true
    let zh: Bool
    let select: (CodexDraftDestination) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var scheme
    @Namespace private var motion

    var body: some View {
        HStack(spacing: 0) {
            ForEach(CodexDraftDestination.allCases, id: \.self) { destination in
                let selected = selection == destination
                let available = destination == .bridge || terminalAvailable
                Button {
                    if available { select(destination) }
                } label: {
                    VStack(spacing: 4) {
                        HStack(spacing: 5) {
                            Image(systemName: destination == .bridge ? "link" : "terminal")
                                .font(.system(size: 13, weight: .medium)).accessibilityHidden(true)
                            Text(destination.title(zh: zh))
                                .font(.subheadline.weight(selected ? .semibold : .medium))
                                .minimumScaleFactor(0.86)
                        }
                        .foregroundStyle(selected ? AnyShapeStyle(LinearGradient(
                            colors: scheme == .dark ? [.cyan, Color(red: 0.78, green: 0.7, blue: 1)] :
                                [Color(red: 0.08, green: 0.31, blue: 0.84), Color(red: 0.48, green: 0.24, blue: 0.82)],
                            startPoint: .leading, endPoint: .trailing)) : AnyShapeStyle(Color.primary))
                        Text(!available ? (zh ? "此连接不支持" : "Not supported") :
                             terminalAvailable ? destination.detail(zh: zh) : (zh ? "连接电脑上的 Codex" : "Use local Codex"))
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 4).padding(.vertical, 8)
                    .frame(maxWidth: .infinity, minHeight: 59)
                    .contentShape(Rectangle())
                    .background {
                        if selected {
                            let shape = RoundedRectangle(cornerRadius: 15, style: .continuous)
                            shape.fill(Color(uiColor: .systemBackground))
                                .overlay(LinearGradient(colors: [.blue.opacity(0.05), .clear, .purple.opacity(0.045)],
                                                        startPoint: .leading, endPoint: .trailing))
                                .overlay(DraftStars(faint: true))
                                .clipShape(shape)
                                .overlay(shape.strokeBorder(Color.indigo.opacity(0.30), lineWidth: 1))
                                .shadow(color: .indigo.opacity(0.09), radius: 2, y: 1)
                                .matchedGeometryEffect(id: "selected", in: motion)
                        }
                    }
                }
                .buttonStyle(.plain).disabled(!available)
                .accessibilityIdentifier("codex.host." + destination.rawValue)
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }
        .padding(3)
        .background(Color.primary.opacity(scheme == .dark ? 0.10 : 0.05), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay { if selection == nil { Rectangle().fill(Color.secondary.opacity(0.25)).frame(width: 1, height: 30).allowsHitTesting(false) } }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.22), value: selection)
        .simultaneousGesture(DragGesture(minimumDistance: 18).onEnded { gesture in
            let d = gesture.translation
            guard abs(d.width) > abs(d.height) * 1.5 else { return }
            if d.width < 0 { select(.bridge) } else if terminalAvailable { select(.terminal) }
        })
    }
}

/// The caller supplies the selected model's ordinary effort list in catalog order.
struct CodexEffortTrack: View {
    let levels: [String]
    let value: String
    let label: String
    let valueLabel: String
    let select: (String) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    static func index(x: CGFloat, width: CGFloat, count: Int) -> Int {
        let t = min(1, max(0, (x - 15) / max(1, width - 30)))
        return Int((t * CGFloat(max(0, count - 1))).rounded())
    }

    var body: some View {
        let index = levels.firstIndex(of: value) ?? 0
        GeometryReader { geometry in
            let width = geometry.size.width
            let x = max(0, width - 30) * CGFloat(index) / CGFloat(max(1, levels.count - 1))
            ZStack(alignment: .leading) {
                Capsule().fill(Color.primary.opacity(0.075)).frame(height: 25)
                LinearGradient(colors: [Color(red: 0.04, green: 0.31, blue: 0.85),
                                        Color(red: 0.39, green: 0.42, blue: 0.99),
                                        Color(red: 0.69, green: 0.53, blue: 1),
                                        Color(red: 0.46, green: 0.29, blue: 0.94)],
                               startPoint: .leading, endPoint: .trailing)
                    .frame(width: x + 15, height: 25)
                    .overlay(DraftStars(faint: false))
                    .frame(width: width, alignment: .leading)
                    .clipShape(Capsule())
                Circle().fill(.white).frame(width: 30, height: 30)
                    .overlay(Circle().strokeBorder(.black.opacity(0.08)))
                    .shadow(color: .black.opacity(0.13), radius: 2, y: 1).offset(x: x)
            }
            .frame(width: width, height: 44)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.13), value: index)
            .contentShape(Rectangle())
            .gesture(SpatialTapGesture().onEnded { move($0.location.x, width) })
            .simultaneousGesture(DragGesture(minimumDistance: 8).onChanged { event in
                if abs(event.translation.width) > abs(event.translation.height) { move(event.location.x, width) }
            })
        }
        .frame(height: 44)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label).accessibilityValue(valueLabel)
        .accessibilityIdentifier("codex.effort")
        .accessibilityAdjustableAction { direction in
            let next = index + (direction == .increment ? 1 : -1)
            if levels.indices.contains(next) { select(levels[next]) }
        }
    }

    private func move(_ x: CGFloat, _ width: CGFloat) {
        let i = Self.index(x: x, width: width, count: levels.count)
        if levels.indices.contains(i), levels[i] != value { select(levels[i]) }
    }
}
