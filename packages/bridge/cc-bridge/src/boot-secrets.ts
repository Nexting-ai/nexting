import { takeBridgeStartupSecrets } from "./bridge-secrets.js";

// Imported first by cli.ts: the secrets pipe is read and closed, and the
// descriptor/token variables are removed from process.env, before any other
// module runs or anything is spawned. The token stays in memory only.
export const BOOT_SECRETS = takeBridgeStartupSecrets();
