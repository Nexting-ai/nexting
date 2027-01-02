import { callAgent } from "./ai-pipeline.js";

type Services = Pick<Parameters<typeof callAgent>[2], "deviceManager" | "gatewayRpc" | "toolRegistry" | "log" | "uploadMedia">;

// This delivery is bound to the initiating connection. Explicit history reads
// have their own route and do not depend on the lifetime of a live socket.
export async function runMessage(
  services: Services, text: string, opts: { deviceId?: string; mediaPaths?: string[] }, httpReply = false,
) {
  const { deviceManager, log } = services;
  const { deviceId, mediaPaths } = opts;
  const owner = deviceId ? deviceManager.getDeviceWs(deviceId) : null;
  const isCurrent = () => !!deviceId && !!owner && deviceManager.getDeviceWs(deviceId) === owner;
  function emit(frame: Record<string, unknown>) {
    if (owner && isCurrent()) owner.send(JSON.stringify(frame));
  }
  try {
    const result = await callAgent(deviceId ?? "web", text, {
      ...services, mediaPaths,
      ownsDevice: isCurrent,
      onToolEvent: event => emit({ type: "tool_event", ...event }),
      onPipelineStatus: status => emit({ type: "pipeline_status", status }),
    });
    if (!httpReply) {
      if (result.content) emit({ type: "agent_message", content: result.content, proactive: false });
      if (result.error) emit({ type: "error", message: result.error });
    }
    return result;
  } catch (error) {
    log.error("Agent request failed");
    if (httpReply) throw error;
    const message = "Agent request failed";
    emit({ type: "error", message });
    return { error: message };
  } finally {
    if (!httpReply) emit({ type: "pipeline_complete" });
  }
}
