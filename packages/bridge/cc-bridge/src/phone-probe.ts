// Simulates the phone: connects to the dev-server's /phone endpoint, lists
// sessions, then opens the transcript of a running session. Proves the full
// Mac-bridge -> cloud -> phone read path end-to-end.
import WebSocket from "ws";

const PORT = Number(process.env.CC_DEV_PORT ?? 7799);
const ws = new WebSocket(`ws://localhost:${PORT}/phone`);

function send(msg: unknown) {
  ws.send(JSON.stringify(msg));
}

ws.on("open", () => {
  console.log("[phone] connected, requesting sessions…");
  send({ type: "get_sessions" });
});

ws.on("message", (data) => {
  const msg = JSON.parse(data.toString());

  if (msg.type === "sessions_result") {
    const sessions = msg.sessions as any[];
    const running = sessions.filter((s) => s.status === "running");
    console.log(
      `\n[phone] bridgeOnline=${msg.bridgeOnline}  total=${sessions.length}  running=${running.length}`,
    );
    console.log("[phone] running sessions:");
    for (const s of running.slice(0, 6)) {
      console.log(
        `   • ${s.key.slice(0, 8)}  [${s.status}]  ${s.cwd}  "${(s.displayName || "").slice(0, 40)}"  msgs=${s.totalMessages}`,
      );
    }
    const target = running[0] ?? sessions[0];
    if (!target) {
      console.log("[phone] no sessions to open");
      ws.close();
      return;
    }
    console.log(`\n[phone] opening transcript of ${target.key.slice(0, 8)}…`);
    send({ type: "get_session_transcript", sessionKey: target.key });
  } else if (msg.type === "session_transcript") {
    if (msg.error) {
      console.log(`[phone] transcript error: ${msg.error}`);
    } else {
      const entries = msg.entries as any[];
      console.log(
        `[phone] transcript: ${entries.length} entries. First 5 kinds + previews:`,
      );
      for (const e of entries.slice(0, 5)) {
        const preview = (e.text ?? e.name ?? e.subtype ?? "")
          .toString()
          .replace(/\s+/g, " ")
          .slice(0, 60);
        console.log(`   [${e.kind}] ${preview}`);
      }
      console.log(
        "\n✅ END-TO-END OK: Mac bridge → cloud → phone read both the session list and a full transcript.",
      );
    }
    ws.close();
  }
});

ws.on("error", (e) => {
  console.error("[phone] error:", (e as Error).message);
  process.exit(1);
});
