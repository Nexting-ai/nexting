import SwiftUI
import UIKit

enum NextingAppearance: String, CaseIterable {
    case system, light, dark

    static let storageKey = "nexting_appearance"

    var colorScheme: ColorScheme? {
        switch self {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }

    fileprivate var interfaceStyle: UIUserInterfaceStyle {
        switch self {
        case .system: return .unspecified
        case .light: return .light
        case .dark: return .dark
        }
    }
}

extension View {
    func nextingAppearance() -> some View {
        modifier(NextingAppearanceModifier())
    }
}

private struct NextingAppearanceModifier: ViewModifier {
    @AppStorage(NextingAppearance.storageKey) private var appearance = NextingAppearance.system

    func body(content: Content) -> some View {
        content
            .background {
                NextingWindowAppearance(style: appearance.interfaceStyle)
                    .frame(width: 0, height: 0)
                    .accessibilityHidden(true)
            }
            .preferredColorScheme(appearance.colorScheme)
    }
}

/// Retained UIKit controllers inherit the same override as the SwiftUI scene.
private struct NextingWindowAppearance: UIViewRepresentable {
    let style: UIUserInterfaceStyle

    func makeUIView(context: Context) -> WindowObserver {
        let observer = WindowObserver()
        observer.isUserInteractionEnabled = false
        observer.style = style
        return observer
    }

    func updateUIView(_ observer: WindowObserver, context: Context) {
        observer.style = style
    }

    final class WindowObserver: UIView {
        var style: UIUserInterfaceStyle = .unspecified {
            didSet { applyStyle() }
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            applyStyle()
        }

        private func applyStyle() {
            guard let window, window.overrideUserInterfaceStyle != style else { return }
            window.overrideUserInterfaceStyle = style
        }
    }
}
