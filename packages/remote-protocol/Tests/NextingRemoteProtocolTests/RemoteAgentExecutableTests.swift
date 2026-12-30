import Testing
@testable import NextingRemoteProtocol

@Test func terminalAgentExecutableSupportsNativeAndInterpretedInstallations() {
    #expect(RemoteAgentEngine.command(executable: "/Users/test/.local/share/claude/versions/2.1.0") == .claude)
    #expect(RemoteAgentEngine.command(executable: "/opt/node_modules/@anthropic-ai/claude-code/cli.js") == .claude)
    #expect(RemoteAgentEngine.command(executable: "/Users/test/.grok/bin/grok") == .grok)
    #expect(RemoteAgentEngine.command(executable: "grok-1.0.25-macos-aarch64") == .grok)
    #expect(RemoteAgentEngine.command(executable: "/Users/test/.grok/downloads/grok-1.0.25-macos-aarch64") == .grok)
    #expect(RemoteAgentEngine.process(executable: "/Users/test/.grok/downloads/grok-1.0.25-macos-aarch64", arguments: ["grok"]) == .grok)
    #expect(RemoteAgentEngine.command(executable: "grok-notes") == nil)
    #expect(RemoteAgentEngine.command(executable: "grok-1.0.25-macos-aarch64.old") == nil)
    #expect(RemoteAgentEngine.command(executable: "grok-1.0.25-macos-aarch64-helper") == nil)
    #expect(RemoteAgentEngine.command(executable: "/bin/node") == nil)
    #expect(RemoteAgentEngine.command(executable: "/tmp/claude-notes.txt") == nil)
    #expect(RemoteAgentEngine.command(executable: "echo grok") == nil)
}

@Test func interpretedAgentIdentityUsesInvokedScriptNotOrdinaryArguments() {
    #expect(RemoteAgentEngine.process(executable: "/usr/bin/node", arguments: ["node", "/opt/node_modules/@anthropic-ai/claude-code/cli.js", "hello"]) == .claude)
    #expect(RemoteAgentEngine.process(executable: "/usr/bin/node", arguments: ["node", "/opt/node_modules/@openai/codex/bin/codex.js"]) == .codex)
    #expect(RemoteAgentEngine.process(executable: "/opt/bun", arguments: ["bun", "/opt/node_modules/@anthropic-ai/claude-code/cli.js"]) == .claude)
    #expect(RemoteAgentEngine.process(executable: "/usr/bin/node", arguments: ["node", "-e", "claude"]) == nil)
    #expect(RemoteAgentEngine.process(executable: "/bin/bash", arguments: ["bash", "-c", "grok"]) == nil)
    #expect(RemoteAgentEngine.process(executable: "/usr/bin/node", arguments: ["node", "/app/server.js", "claude"]) == nil)
}
