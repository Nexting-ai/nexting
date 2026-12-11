import path from "node:path";
import type { Ledger } from "../scheduler/index.js";
import { isDispatchQuotaEngine, quotaModel, type DispatchQuotaContext, type DispatchQuotaEngine, type QuotaModel } from "./types.js";

export class DispatchQuotaAccounts {
  private readonly active = { pi: new Set<DispatchQuotaContext>(), opencode: new Set<DispatchQuotaContext>() };
  private readonly last: Partial<Record<DispatchQuotaEngine, DispatchQuotaContext>> = {};

  constructor(private readonly ledger: Ledger, private readonly changed: (engine: DispatchQuotaEngine) => void) {
    for (const entry of ledger.all()) {
      if (entry.type !== "tide.dispatch_account" || !isDispatchQuotaEngine(entry.engine) ||
          typeof entry.cwd !== "string" || !path.isAbsolute(entry.cwd)) continue;
      const models = Array.isArray(entry.models) ? entry.models.flatMap(item => {
        const model = quotaModel(item?.provider, item?.model, item?.openCodeDatabase);
        return model ? [model] : [];
      }) : [];
      this.last[entry.engine] = { cwd: entry.cwd, ...(models.length ? { models } : {}) };
    }
  }

  contexts(engine: DispatchQuotaEngine): readonly DispatchQuotaContext[] {
    if (this.active[engine].size) return [...this.active[engine]];
    const previous = this.last[engine];
    return previous ? [previous] : [];
  }

  begin(engine: DispatchQuotaEngine, cwd: string) {
    const context: DispatchQuotaContext = { cwd: path.resolve(cwd) };
    const active = this.active[engine];
    const edit = (update: () => void) => {
      const before = JSON.stringify(this.contexts(engine));
      update();
      if (before !== JSON.stringify(this.contexts(engine))) this.changed(engine);
    };
    edit(() => { active.add(context); this.last[engine] = context; });
    return {
      observe: (models: readonly QuotaModel[]) => {
        if (active.has(context) && models.length) edit(() => { context.models = models; });
      },
      finish: () => {
        if (!active.has(context)) return;
        edit(() => { active.delete(context); });
        if (this.last[engine] === context) {
          try { this.ledger.append("tide.dispatch_account", { engine, ...context }); }
          catch { /* An unavailable ledger leaves the current in-memory account usable. */ }
        }
      },
    };
  }
}
