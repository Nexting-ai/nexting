import type { Root, PhrasingContent, RootContent } from "mdast";
import { normalizeWorkspaceBrowserUrl } from "../../../electron/shared/workspace-panels";

// Only literal loopback hosts. Do not let URL canonicalization turn credentials,
// relative paths, other schemes or alternate numeric spellings into a local link.
export function agentLocalUrl(value?: string): string | null {
  if (!value || /[\s\\\u0000-\u001f\u007f]/.test(value)) return null;
  const match = /^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\])(?::([0-9]{1,5}))?(?=[/?#]|$)/i.exec(value);
  if (!match || (!match[1] && !match[3]) || Number(match[3]) === 0) return null;
  return normalizeWorkspaceBrowserUrl(value);
}

export function localLinks(text: string) {
  const found: { start: number; text: string; url: string }[] = [];
  const pattern = /(?:^|[\s("\x27\x60<（【「，。：；、])((?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#][^\s<>"'\x60\\，。；！：、？（）【】「」]*)?)(?=$|[\s<>"'\x60),;!，。；！：、？（）【】「」]|\.(?![\w.]))/gi;
  for (const match of text.matchAll(pattern)) {
    let value = match[1].replace(/[.,;!?…]+$/, "");
    const extra = value.split(")").length - value.split("(").length;
    if (extra > 0) value = value.replace(/\)+$/, tail => tail.slice(0, -extra));
    const url = agentLocalUrl(value);
    if (url) found.push({ start: match.index! + match[0].length - match[1].length, text: value, url });
  }
  return found;
}

// Add only link nodes. Preserve literal text, inline code styling, existing
// Markdown links, fenced code contents and the source used by Copy/Send.
export function remarkAgentLinks() {
  return (tree: Root) => {
    function visit(parent: { children: RootContent[] }) {
      for (let i = parent.children.length - 1; i >= 0; --i) {
        const child = parent.children[i];
        if (child.type === "link" || child.type === "linkReference") continue;
        if ("children" in child) { visit(child); continue; }
        if (child.type !== "text" && child.type !== "inlineCode") continue;
        const links = localLinks(child.value);
        if (!links.length) continue;
        const nodes: PhrasingContent[] = [];
        let offset = 0;
        for (const item of links) {
          if (item.start > offset) nodes.push({ type: child.type, value: child.value.slice(offset, item.start) });
          nodes.push({ type: "link", url: item.url, children: [{ type: child.type, value: item.text }] });
          offset = item.start + item.text.length;
        }
        if (offset < child.value.length) nodes.push({ type: child.type, value: child.value.slice(offset) });
        parent.children.splice(i, 1, ...nodes);
      }
    }
    visit(tree);
  };
}
