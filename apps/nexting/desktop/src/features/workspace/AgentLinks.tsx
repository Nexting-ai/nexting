import { createContext, useContext, type ReactNode } from "react";
import { localLinks } from "./agent-links";

type Preview = (url: string) => void;

// The hub owns the browser. Each conversation separately checks whether
// "localhost" in its transcript really means this computer.
export const HubBrowser = createContext<Preview | null>(null);
export const LocalPreview = createContext<Preview | null>(null);
export function useLocalPreview(enabled: boolean) {
  const open = useContext(HubBrowser);
  return enabled ? open : null;
}

export function LocalLink({ url, open, children }: { url: string; open: Preview; children: ReactNode }) {
  return <a href={url} title={url} className="agent-local-link" onClick={event => {
    event.preventDefault();
    event.stopPropagation();
    open(url);
  }}>{children}</a>;
}

export function useAgentOutput(text?: string) {
  const open = useContext(LocalPreview);
  if (!text || !open) return text;
  const parts: ReactNode[] = [];
  let offset = 0;
  for (const link of localLinks(text)) {
    parts.push(text.slice(offset, link.start),
      <LocalLink key={link.start} url={link.url} open={open}>{link.text}</LocalLink>);
    offset = link.start + link.text.length;
  }
  if (!parts.length) return text;
  return <>{parts}{text.slice(offset)}</>;
}
