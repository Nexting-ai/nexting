export type WorkspaceReadFileResult = {
  path: string;
  name: string;
  size: number;
  mtimeMs?: number;
} & (
  | { kind: "text"; content: string; truncated: boolean }
  | ({ content?: never; truncated?: never; dataUrl: string } & (
      | { kind: "image"; mime: string }
      | { kind: "pdf" }
    ))
  | { kind: "binary" }
);
