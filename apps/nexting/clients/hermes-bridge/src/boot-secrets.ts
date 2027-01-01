import { takeStartupSecrets } from "./startup-secrets.js";

// Imported first by main.ts: ESM evaluates imports in order, so the pipe is
// drained and NEXTING_SECRETS_FD removed before any other module loads.
export const bootSecrets = takeStartupSecrets();
