import SafariServices
import UIKit
import WebKit

/// Runs document-local scripts in an opaque sandbox so generated HTML can paint
/// its content, without network, local-file, parent-document, or native access.
/// Blocking rules must be installed before any document bytes enter WebKit.
@MainActor
final class CodexSafeHTMLPreviewController:
    UIViewController, WKNavigationDelegate, WKUIDelegate
{
    private static let ruleIdentifier = "agentcontrol-safe-html-preview-v1"
    private static let blockingRules = #"""
    [
      {
        "trigger": {
          "url-filter": "^https?://",
          "resource-type": ["document", "image", "style-sheet", "script", "font", "media", "raw", "svg-document"]
        },
        "action": { "type": "block" }
      }
    ]
    """#

    private let source: String
    private let statusLabel = UILabel()
    private let sourceButton = UIButton(type: .system)
    private let contentHost = UIView()
    private let sourceView = UITextView()
    private var webView: WKWebView?
    private var showingSource = false
    private let linkHandler = PreviewLinkHandler()

    private static let linkWorld = WKContentWorld.world(name: "AgentControlPreviewLinks")

    // A local compatibility layer, never a connection to the desktop host.
    static let fragmentRuntime = #"""
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
    html,body{margin:0;font-family:system-ui,-apple-system,sans-serif;color:#202020;background:#fff}
    button{font:inherit;border:0;cursor:pointer}svg.lucide{width:24px;height:24px;vertical-align:middle}
    .viz-dotted-background{background-image:radial-gradient(#ddd 1px,transparent 1px);background-size:20px 20px}
    </style>
    <script>
    (()=>{
      const paths={
        'copy':'<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
        'chevron-down':'<path d="m6 9 6 6 6-6"/>',
        'chevron-right':'<path d="m9 6 6 6-6 6"/>',
        'signal':'<path d="M2 20h2v-3H2zm6 0h2v-7H8zm6 0h2V9h-2zm6 0h2V5h-2z"/>',
        'wifi':'<path d="M2 8a16 16 0 0 1 20 0M5 12a11 11 0 0 1 14 0M8 16a6 6 0 0 1 8 0"/><circle cx="12" cy="20" r="1"/>',
        'battery-full':'<rect x="2" y="6" width="18" height="12" rx="2"/><path d="M23 10v4M6 10v4M10 10v4M14 10v4"/>'
      };
      const createIcons=()=>document.querySelectorAll('[data-lucide]').forEach(node=>{
        const name=node.getAttribute('data-lucide');
        if(!paths[name]){node.textContent=name;node.setAttribute('aria-label',name);return;}
        const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
        svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('fill','none');
        svg.setAttribute('stroke','currentColor');svg.setAttribute('stroke-width','2');
        svg.setAttribute('stroke-linecap','round');svg.setAttribute('stroke-linejoin','round');
        svg.setAttribute('class','lucide');svg.setAttribute('aria-hidden','true');
        svg.innerHTML=paths[name];node.replaceWith(svg);
      });
      window.lucide={createIcons};
      // Memory-only state belongs to this page instance. It is not synced back.
      window.openai={widgetState:null,setWidgetState:async value=>{window.openai.widgetState=value;}};
      document.addEventListener('DOMContentLoaded',createIcons);
    })();
    </script>
    """#

    static func preparedSource(_ source: String) -> String {
        // Complete HTML documents keep their own presentation. Desktop fragments
        // receive only the bounded offline compatibility layer.
        let complete = source.range(of: #"<(?:!doctype|html)(?:\s|>)"#,
                                    options: [.regularExpression, .caseInsensitive]) != nil
        if complete {
            if source.range(of: #"name\s*=\s*["']?viewport"#, options: [.regularExpression, .caseInsensitive]) == nil,
               let head = source.range(of: #"<head(?:\s[^>]*)?>"#, options: [.regularExpression, .caseInsensitive]) {
                var document = source
                document.insert(contentsOf: "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">", at: head.upperBound)
                return document
            }
            return source
        }
        return "<!doctype html><html><head>\(fragmentRuntime)</head><body>\(source)</body></html>"
    }

    static func sandboxedDocument(source: String) -> String {
        let escaped = preparedSource(source).replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
        // The child inherits this policy and cannot weaken it by removing its
        // own meta tags. No allow-same-origin/top-navigation/popups/downloads.
        return """
        <!doctype html><html><head><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; worker-src 'none'; object-src 'none'; frame-src about:; base-uri 'none'; form-action 'none'">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <style>html,body{margin:0;width:100%;height:100%;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block}</style>
        </head><body><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="\(escaped)"></iframe></body></html>
        """
    }

    static let networkHardeningScript = """
    // WebRTC data channels are not covered by connect-src in every WebKit.
    for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
      Object.defineProperty(globalThis, name, {value: undefined, writable: false, configurable: false});
    }
    """

    private static let linkScript = """
    document.addEventListener('click', event => {
      const anchor = event.composedPath().find(node => node instanceof HTMLAnchorElement);
      if (!anchor || !/^https?:/i.test(anchor.href)) return;
      event.preventDefault();
      if (event.isTrusted) window.webkit.messageHandlers.openPreviewLink.postMessage(anchor.href);
    }, true);
    """

    init(source: String) {
        self.source = source
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = CodexTUITheme.bg
        setupLayout()
        compileBlockingRulesThenLoad()
    }

    private func setupLayout() {
        statusLabel.translatesAutoresizingMaskIntoConstraints = false
        statusLabel.font = .systemFont(ofSize: 12)
        statusLabel.textColor = CodexTUITheme.dim
        statusLabel.text = L10n.isZh ? "当前文件预览 · 外部资源不可用" : "Current file preview · external resources unavailable"

        sourceButton.translatesAutoresizingMaskIntoConstraints = false
        sourceButton.setTitle(L10n.isZh ? "源码" : "Source", for: .normal)
        sourceButton.titleLabel?.font = .systemFont(ofSize: 12, weight: .medium)
        sourceButton.addTarget(self, action: #selector(toggleSource), for: .touchUpInside)

        contentHost.translatesAutoresizingMaskIntoConstraints = false
        sourceView.translatesAutoresizingMaskIntoConstraints = false
        sourceView.backgroundColor = CodexTUITheme.bg
        sourceView.textColor = CodexTUITheme.fg
        sourceView.font = ChatPaperTypography.mono(12)
        sourceView.isEditable = false
        sourceView.isSelectable = true
        sourceView.text = source

        view.addSubview(statusLabel)
        view.addSubview(sourceButton)
        view.addSubview(contentHost)
        contentHost.addSubview(sourceView)
        NSLayoutConstraint.activate([
            statusLabel.topAnchor.constraint(equalTo: view.topAnchor, constant: 8),
            statusLabel.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 12),
            sourceButton.centerYAnchor.constraint(equalTo: statusLabel.centerYAnchor),
            sourceButton.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -12),
            statusLabel.trailingAnchor.constraint(lessThanOrEqualTo: sourceButton.leadingAnchor, constant: -8),
            contentHost.topAnchor.constraint(equalTo: statusLabel.bottomAnchor, constant: 8),
            contentHost.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            contentHost.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            contentHost.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            sourceView.topAnchor.constraint(equalTo: contentHost.topAnchor),
            sourceView.leadingAnchor.constraint(equalTo: contentHost.leadingAnchor),
            sourceView.trailingAnchor.constraint(equalTo: contentHost.trailingAnchor),
            sourceView.bottomAnchor.constraint(equalTo: contentHost.bottomAnchor),
        ])
    }

    private func compileBlockingRulesThenLoad() {
        WKContentRuleListStore.default().compileContentRuleList(
            forIdentifier: Self.ruleIdentifier,
            encodedContentRuleList: Self.blockingRules
        ) { [weak self] ruleList, error in
            Task { @MainActor in
                guard let self else { return }
                guard error == nil, let ruleList else {
                    self.showSource(
                        status: L10n.isZh
                            ? "安全规则不可用，已仅显示源码"
                            : "Safe rules unavailable; showing source only")
                    return
                }
                self.installWebView(ruleList: ruleList)
            }
        }
    }

    private func installWebView(ruleList: WKContentRuleList) {
        let configuration = WKWebViewConfiguration()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.websiteDataStore = .nonPersistent()
        configuration.userContentController.add(ruleList)
        configuration.userContentController.addUserScript(WKUserScript(
            source: Self.networkHardeningScript,
            injectionTime: .atDocumentStart, forMainFrameOnly: false))
        // Only this isolated-world listener can open Safari. Document scripts
        // cannot access its handler or forge a trusted click in this world.
        linkHandler.owner = self
        configuration.userContentController.add(
            linkHandler, contentWorld: Self.linkWorld, name: "openPreviewLink")
        configuration.userContentController.addUserScript(WKUserScript(
            source: Self.linkScript, injectionTime: .atDocumentStart,
            forMainFrameOnly: false, in: Self.linkWorld))

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = false
        webView.isInspectable = false
        contentHost.insertSubview(webView, belowSubview: sourceView)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: contentHost.topAnchor),
            webView.leadingAnchor.constraint(equalTo: contentHost.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: contentHost.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: contentHost.bottomAnchor),
        ])
        self.webView = webView
        sourceView.isHidden = true
        webView.loadHTMLString(Self.sandboxedDocument(source: source), baseURL: nil)
    }

    @objc private func toggleSource() {
        guard webView != nil else { return }
        showingSource.toggle()
        sourceView.isHidden = !showingSource
        webView?.isHidden = showingSource
        sourceButton.setTitle(
            showingSource
                ? (L10n.isZh ? "预览" : "Preview")
                : (L10n.isZh ? "源码" : "Source"),
            for: .normal)
    }

    private func showSource(status: String) {
        showingSource = true
        sourceView.isHidden = false
        webView?.isHidden = true
        sourceButton.isEnabled = false
        statusLabel.text = status
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        // NSURL-backed WebKit about: URLs have an empty .path on iOS.
        if let url = navigationAction.request.url,
           let documentURL = url.absoluteString.split(separator: "#").first,
           documentURL == "about:blank" || documentURL == "about:srcdoc" {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        showSource(status: L10n.isZh ? "页面运行中断，已显示源码" : "Page stopped; showing source")
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        guard (error as NSError).code != NSURLErrorCancelled else { return }
        showSource(status: L10n.isZh ? "页面加载失败，已显示源码" : "Page failed to load; showing source")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
                 withError error: Error) {
        self.webView(webView, didFail: navigation, withError: error)
    }

    private final class PreviewLinkHandler: NSObject, WKScriptMessageHandler {
        weak var owner: CodexSafeHTMLPreviewController?

        func userContentController(_ userContentController: WKUserContentController,
                                   didReceive message: WKScriptMessage) {
            guard message.name == "openPreviewLink",
                  let value = message.body as? String,
                  let url = URL(string: value),
                  url.scheme == "http" || url.scheme == "https",
                  let owner, owner.presentedViewController == nil else { return }
            // The computer's own loopback address means nothing on the
            // phone: copy it, like links on the paper, never open it.
            guard !CodexLinkPolicy.isLoopbackLink(url) else {
                UIPasteboard.general.string = url.absoluteString
                return
            }
            owner.present(SFSafariViewController(url: url), animated: true)
        }
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        nil
    }
}
