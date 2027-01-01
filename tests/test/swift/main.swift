import Foundation

struct Fixture: Decodable {
    let name: String
    let text: String
    let zh: Bool
    let title: String
    let summary: String
    let detail: String
}
let fixtures = try JSONDecoder().decode([Fixture].self, from: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))
for f in fixtures {
    let actual = AgentActivityPresentation.tool(name: f.name, text: f.text, zh: f.zh)
    precondition(actual.title == f.title, "title mismatch: \(f.name)")
    precondition(actual.summary == f.summary, "summary mismatch")
    precondition(actual.detail == f.detail, "detail mismatch")
}
precondition(AgentActivityPresentation.isTool(role: "tool", card: nil))
precondition(AgentActivityPresentation.isTool(role: "assistant", card: "tool"))
precondition(!AgentActivityPresentation.isTool(role: "assistant", card: nil))
precondition(!AgentActivityPresentation.isTool(role: "user", card: "tool"))
precondition(!AgentActivityPresentation.isTool(role: "tool", card: "error"))
let long = String(repeating: "a", count: 100_000)
let clipped = AgentActivityPresentation.tool(text: long, zh: false)
precondition(clipped.detail.count < 16_100)
precondition(clipped.detail.hasSuffix("Content truncated"))
let oversizedFile = "<path>/x</path><type>file</type><content>" + long + "</content>"
precondition(AgentActivityPresentation.tool(text: oversizedFile, zh: true).summary.isEmpty)
precondition(AgentActivityPresentation.working(zh: true) != AgentActivityPresentation.stopping(zh: true))
print("Agent activity: shared fixtures and boundary checks passed")
