import { randomUUID } from "node:crypto";
import type { ToolApproval } from "../scheduler-runners/index.js";
import type { SchedulerSnapshot, StepView } from "./scheduler-protocol.js";

type Pending = { workId: string; stepId: string; brief: string; finish: (allow: boolean) => void };

// A tool request lives only as long as its process and paired connection. Never
// restore an approval from the scheduler ledger after a restart or retry.
export class SchedulerToolApprovals {
  private readonly pending = new Map<string, Pending>();
  constructor(private readonly changed: () => void) {}

  request(workId: string, stepId: string, tool: ToolApproval, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || this.pending.size >= 8) return Promise.resolve(false);
    if (!tool.input || Buffer.byteLength(tool.input) > 16_384) return Promise.resolve(false);
    let args: unknown;
    try { args = JSON.parse(tool.input); } catch { return Promise.resolve(false); }
    const brief = JSON.stringify({
      step: stepId, engine: tool.engine, cwd: tool.cwd, tool: tool.tool, arguments: args,
    }, null, 2);
    if (Buffer.byteLength(brief) > 16_384) return Promise.resolve(false);
    const id = "tool-" + randomUUID();
    return new Promise(resolve => {
      const deny = () => finish(false);
      const finish = (allow: boolean) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", deny);
        resolve(allow && !signal.aborted);
        this.changed();
      };
      const timer = setTimeout(deny, 120_000);
      timer.unref();
      this.pending.set(id, { workId, stepId, brief, finish });
      signal.addEventListener("abort", deny, { once: true });
      this.changed();
    });
  }

  get(workId: string, id: string): Pending | undefined {
    const item = this.pending.get(id);
    return item?.workId === workId ? item : undefined;
  }

  cancel(workId?: string) {
    for (const item of this.pending.values()) {
      if (workId === undefined || workId === item.workId) item.finish(false);
    }
  }

  project(works: SchedulerSnapshot["works"]): SchedulerSnapshot["works"] {
    if (!this.pending.size) return works;
    return works.map(work => {
      const gates: StepView[] = [];
      for (const [id, item] of this.pending) {
        if (item.workId !== work.id) continue;
        gates.push({ id, i: work.steps.length + gates.length, kind: "gate", size: "S", status: "you", origin: "gate",
          act: "允许执行这一次工具操作？", brief: item.brief, acceptance: "", inputs: [] });
      }
      return gates.length ? { ...work, status: "waiting_you", steps: [...work.steps, ...gates] } : work;
    });
  }
}
