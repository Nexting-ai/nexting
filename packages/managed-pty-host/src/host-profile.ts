import type { LocalLeadProvider } from "./local-lead.js";

export const hostStateFolder = ".nexting-selfhost";

// A self-hosted daemon has no ambient provider. An embedder can supply one
// explicitly using ManagedPtyDaemonOptions.localLead.
export const defaultLocalLead: LocalLeadProvider | undefined = undefined;
