import { AgentReplyImage, ReplyImages, replyImagePath } from "./AgentReplyImage";
import { LocalPreview } from "./AgentLinks";
import { remarkAgentLinks } from "./agent-links";
import { memo, useContext, useMemo } from "react";
import Markdown, { defaultUrlTransform, type Components, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import CodeBlock from "../../app/ui/CodeBlock";
import { useLanguage } from "../../lib/l10n";
import "../../../../../../shared/chat-markdown/typography.css";

// Only the image component gets local file URLs. Markdown links keep the
// default protocol filter, and file URLs are never assigned to a DOM src.
const localImageUrl: UrlTransform = (url, key, node) =>
  key === "src" && node.tagName === "img" && /^file:\/\/\//i.test(url) ? url : defaultUrlTransform(url);

function ReplyImage({ src, alt }: { src?: string; alt?: string }) {
  const scope = useContext(ReplyImages);
  const language = useLanguage();
  const path = replyImagePath(src, scope?.cwd);
  if (!scope || !path) return <span>{alt || src?.split("/").at(-1) || "image"}</span>;
  return <AgentReplyImage key={JSON.stringify([scope.accountId, scope.sourceDeviceId, scope.sessionId, path])}
    scope={scope} language={language} path={path} alt={alt} />;
}

const blocks: Components = {
  table: ({ children }) => (
    <div className="chat-markdown__table" tabIndex={0} role="region" aria-label="Table">
      <table>{children}</table>
    </div>
  ),
};

/** The host owns the .chat-markdown root, link actions and image policy.
 * Keep the same parser for live and completed text; never trim/rewrite chunks. */
const plugins = [remarkGfm];
const agentPlugins = [remarkGfm, remarkAgentLinks];
export default memo(function MarkdownContent({ children, components, agentReply }: {
  agentReply?: boolean;
  children: string;
  components?: Components;
}) {
  const language = useLanguage();
  const local = useContext(LocalPreview);
  const images = !!useContext(ReplyImages) && agentReply;
  // Keep the renderer type stable as chunks arrive so focus and copy feedback survive.
  const pre = useMemo<NonNullable<Components["pre"]>>(
    () => ({ children }) => <CodeBlock language={language}>{children}</CodeBlock>, [language],
  );
  const renderers = useMemo<Components>(() => ({
    ...blocks, pre, ...components, ...(images && { img: ReplyImage }),
  }), [pre, components, images]);
  return <Markdown remarkPlugins={local ? agentPlugins : plugins} components={renderers}
    urlTransform={images ? localImageUrl : undefined}>{children}</Markdown>;
});
