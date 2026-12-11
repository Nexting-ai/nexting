// Protocol-neutral cloud dial policy, retained exports for existing Grok callers.
export { CLOUD_HANDSHAKE_TIMEOUT_MS as GROK_HANDSHAKE_TIMEOUT_MS,
  cloudBridgeEndpoints as grokCloudEndpoints, cloudBridgeSocketOptions as grokCloudSocketOptions,
  type CloudBridgeSocketOptions as GrokCloudSocketOptions } from "../../cloud-dial.js";
