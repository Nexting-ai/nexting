import type { DispatchEngine } from "../dispatch-bar/dispatch-policy";

export type HubComposerAttachment =
  | {
      id: string;
      kind: "file";
      name: string;
      path?: string;
      meta?: string;
    }
  | {
      id: string;
      kind: "folder";
      name: string;
      path: string;
    }
  | {
      id: string;
      kind: "session";
      sessionId: string;
      title: string;
      subtitle?: string;
      engine?: DispatchEngine | null;
      contextText?: string;
    }
  | {
      id: string;
      kind: "quote";
      title: string;
      excerpt: string;
    };
