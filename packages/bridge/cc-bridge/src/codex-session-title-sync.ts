import type { SessionInfo } from "./types.js";

export type CodexObservedTitle = {
  title: string;
  nameSource: "app-title" | "preview";
};

/** Observe only the opened/created/active thread's metadata. Title generation
 * can lag the first message or turn completion; a finite retry window handles
 * that race without making the picker a polling catalog. No transcript reads,
 * invented first-message names, or row reordering. */
export function createCodexSessionTitleSync(deps: {
  read: (id: string) => Promise<CodexObservedTitle | null>;
  changed: () => void;
  delaysMs?: number[];
}) {
  const titles = new Map<string, CodexObservedTitle>();
  const jobs = new Map<string, { timer?: ReturnType<typeof setTimeout> }>();
  const delays = deps.delaysMs ?? [500, 1500, 3000, 10_000, 30_000];
  let stopped = false;

  function forget(id: string) {
    id = id.toLowerCase();
    const job = jobs.get(id);
    if (job?.timer) clearTimeout(job.timer);
    jobs.delete(id);
    titles.delete(id);
  }

  function observe(id: string, restart = false) {
    id = id.toLowerCase();
    if (restart) {
      const pending = jobs.get(id);
      if (pending?.timer) clearTimeout(pending.timer);
      jobs.delete(id);
    }
    if (
      stopped ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ||
      jobs.has(id)
    ) return;
    // Bound both pending reads and retained title overlays on busy hosts.
    if (jobs.size >= 200) return;
    const job: { timer?: ReturnType<typeof setTimeout> } = {};
    jobs.set(id, job);
    const schedule = (attempt: number) => {
      if (attempt >= delays.length) {
        jobs.delete(id);
        return;
      }
      job.timer = setTimeout(async () => {
        let title: CodexObservedTitle | null = null;
        try {
          title = await deps.read(id);
        } catch {
          // Keep the last verified title and continue the bounded retry window.
        }
        if (stopped || jobs.get(id) !== job) return;
        if (title?.title.trim()) {
          const prior = titles.get(id);
          if (prior?.title !== title.title || prior?.nameSource !== title.nameSource) {
            if (titles.size >= 200 && !titles.has(id)) {
              const oldest = titles.keys().next().value;
              if (oldest) titles.delete(oldest);
            }
            titles.set(id, title);
            deps.changed();
          }
        }
        schedule(attempt + 1);
      }, delays[attempt]);
      job.timer.unref?.();
    };
    schedule(0);
  }

  return {
    observe,
    forget,
    /** A full official list or a native rename supersedes older observations. */
    acceptSnapshot() {
      const observing = [...jobs.keys()];
      for (const id of [...observing, ...titles.keys()]) forget(id);
      // A first/new-thread snapshot may land before its preview is written.
      // Supersede old reads but keep the bounded title-observation window.
      for (const id of observing) observe(id);
    },
    apply<T extends Pick<SessionInfo, "sessionId" | "title">>(rows: T[]): T[] {
      return rows.map(row => {
        const title = titles.get(row.sessionId.toLowerCase());
        if (!title) return row;
        return { ...row, ...title, titleRevision: undefined, titleUpdatedAt: undefined };
      });
    },
    stop() {
      stopped = true;
      for (const id of [...jobs.keys(), ...titles.keys()]) forget(id);
    },
  };
}
