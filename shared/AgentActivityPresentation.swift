import Foundation

/// Presentation only. Never rewrites stored messages or infers execution success.
enum AgentActivityPresentation {
    static let maximumDetailCharacters = 16_000

    static func isTool(role: String, card: String?) -> Bool {
        role != "user" && card != "error" && (role == "tool" || card == "tool")
    }

    static func working(zh: Bool) -> String { zh ? "工作中…" : "Working…" }
    static func stopping(zh: Bool) -> String { zh ? "正在停止…" : "Stopping…" }

    static func toolTitle(_ name: String, zh: Bool) -> String {
        switch name.lowercased() {
        case "read", "read_file", "file_read": return zh ? "读取文件" : "Read file"
        case "write", "write_file", "file_write": return zh ? "写入文件" : "Write file"
        case "edit", "edit_file", "apply_patch": return zh ? "编辑文件" : "Edit file"
        case "grep", "search_files": return zh ? "搜索文件内容" : "Search file contents"
        case "glob", "list_files", "list_directory", "list_dir": return zh ? "查找文件" : "Find files"
        case "bash", "pwsh", "shell", "exec", "exec_command": return zh ? "执行命令" : "Run command"
        case "run_code", "code": return zh ? "运行代码" : "Run code"
        case "web_search", "search": return zh ? "搜索网页" : "Search the web"
        case "web_fetch", "fetch": return zh ? "读取网页" : "Read webpage"
        case "computer_observe": return zh ? "查看电脑" : "Check computer"
        case "computer_list": return zh ? "列出我的电脑" : "List my computers"
        case "computer_delegate": return zh ? "委派任务" : "Delegate task"
        case "computer_wait": return zh ? "正在监听" : "Listening"
        case "computer_stop": return zh ? "停止任务" : "Stop task"
        default: return zh ? "工具操作" : "Tool activity"
        }
    }

    struct Tool: Equatable {
        let title: String
        let summary: String
        let detail: String
    }

    /// Call only for typed tool rows, never arbitrary user/assistant text.
    static func tool(name: String = "", text: String, zh: Bool) -> Tool {
        let bounded = String(text.prefix(maximumDetailCharacters))
        let clipped = text.count > maximumDetailCharacters
        let suffix = clipped ? (zh ? "\n…内容已截断" : "\n…Content truncated") : ""
        if !clipped, let file = fileResult(bounded) {
            let title = file.content.trimmingCharacters(in: .whitespacesAndNewlines) == "Created file"
                ? (zh ? "已创建文件" : "File created")
                : (zh ? "文件操作结果" : "File operation result")
            return Tool(title: title, summary: (file.path as NSString).lastPathComponent,
                        detail: file.path + "\n\n" + file.content)
        }
        let trimmed = bounded.trimmingCharacters(in: .whitespacesAndNewlines)
        // Phone paper rows carry only `text` (e.g. "computer_delegate: Mac mini"): the tool is the prefix.
        let identifier = name.isEmpty ? (trimmed.split(separator: ":", maxSplits: 1).first.map(String.init) ?? trimmed) : name
        let title = toolTitle(identifier, zh: zh)
        // Computer Link rows name their target computer; other output is available on expansion, not used as a raw header.
        let summary = identifier.hasPrefix("computer_") && trimmed.contains(": ")
            ? String(trimmed.split(separator: ":", maxSplits: 1)[1]).trimmingCharacters(in: .whitespaces) : ""
        return Tool(title: title, summary: summary, detail: bounded + suffix)
    }

    private static func fileResult(_ text: String) -> (path: String, content: String)? {
        // Exact legacy file-result envelope; no XML entity/network resolution.
        let pattern = #"\A\s*<path>([^<>]+)</path>\s*<type>file</type>\s*<content>([\s\S]*)</content>\s*\z"#
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              let pathRange = Range(match.range(at: 1), in: text),
              let contentRange = Range(match.range(at: 2), in: text) else { return nil }
        return (String(text[pathRange]).trimmingCharacters(in: .whitespacesAndNewlines),
                String(text[contentRange]).trimmingCharacters(in: .whitespacesAndNewlines))
    }
}
