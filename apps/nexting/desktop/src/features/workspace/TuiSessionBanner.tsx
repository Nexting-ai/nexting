import type { HubSubAgentSurfaceProfile } from "../next-hub/hub-subagent-surface";

function compactCwd(cwd?: string | null): string {
  if (!cwd) return "";
  return cwd.trim().replace(/^\/Users\/[^/]+/, "~");
}

export type TuiSessionBannerProps = {
  surface: HubSubAgentSurfaceProfile;
  title?: string | null;
  cwd?: string | null;
  modelLabel?: string | null;
};

/**
 * Pure, truthful per-CLI terminal startup header rendered at the top of TUI
 * transcript views. Displays only real brand marks and recorded session metadata
 * (never fabricated version numbers, token counters, or mode flags).
 */
export default function TuiSessionBanner({
  surface,
  title,
  cwd,
  modelLabel,
}: TuiSessionBannerProps) {
  const cleanTitle = title?.trim() || "";
  const cleanCwd = compactCwd(cwd);
  const cleanModel = modelLabel?.trim() || "";

  if (surface.id === "claude-tui") {
    return (
      <div className="tui-banner tui-banner--claude" aria-label={surface.cliName}>
        {surface.asciiBanner && (
          <pre className="tui-banner__claude-mascot" aria-hidden="true">
            {surface.asciiBanner.join("\n")}
          </pre>
        )}
        <div className="tui-banner__meta">
          <div className="tui-banner__line">
            <strong>{surface.cliName}</strong>
            {cleanModel && <span className="tui-banner__dim">· {cleanModel}</span>}
          </div>
          {cleanTitle && (
            <div className="tui-banner__line tui-banner__dim">
              <span>{cleanTitle}</span>
            </div>
          )}
          {cleanCwd && (
            <div className="tui-banner__line tui-banner__dim">
              <span>{cleanCwd}</span>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (surface.id === "gemini-tui" || surface.id === "qwen-tui") {
    const meta = [cleanModel, cleanCwd, cleanTitle].filter(Boolean).join(" · ");
    return (
      <div
        className={`tui-banner tui-banner--${surface.id === "gemini-tui" ? "gemini" : "qwen"}`}
        aria-label={surface.cliName}
      >
        {surface.asciiBanner && (
          <pre className="tui-banner__ascii-gradient" aria-hidden="true">
            {surface.asciiBanner.join("\n")}
          </pre>
        )}
        {meta && <div className="tui-banner__sub tui-banner__dim">{meta}</div>}
      </div>
    );
  }

  if (surface.id === "opencode-tui") {
    return (
      <div className="tui-banner tui-banner--opencode" aria-label={surface.cliName}>
        <div className="tui-banner__opencode-title">
          <span className="tui-banner__accent" aria-hidden="true">
            #
          </span>
          <strong>{cleanTitle || surface.cliName}</strong>
        </div>
        <div className="tui-banner__opencode-meta tui-banner__dim">
          {cleanModel && <span>{cleanModel}</span>}
          {cleanCwd && <span>{cleanCwd}</span>}
        </div>
      </div>
    );
  }

  if (surface.id === "grok-tui") {
    const sub = [cleanCwd, cleanTitle].filter(Boolean).join(" · ");
    return (
      <div className="tui-banner tui-banner--grok" aria-label={surface.cliName}>
        {surface.asciiBanner && (
          <pre className="tui-banner__grok-hero" aria-hidden="true">
            {surface.asciiBanner.join("\n")}
          </pre>
        )}
        {sub && <div className="tui-banner__sub tui-banner__dim">{sub}</div>}
      </div>
    );
  }

  if (surface.id === "cursor-tui") {
    const sub = [cleanCwd, cleanTitle].filter(Boolean).join(" · ");
    return (
      <div className="tui-banner tui-banner--cursor" aria-label={surface.cliName}>
        <div className="tui-banner__row">
          <strong>{surface.cliName}</strong>
          <span className="tui-banner__cursor-badge">{surface.cliCommand}</span>
          {cleanModel && <span className="tui-banner__dim">{cleanModel}</span>}
        </div>
        {sub && <div className="tui-banner__sub tui-banner__dim">{sub}</div>}
      </div>
    );
  }

  if (surface.id === "kimi-tui") {
    return (
      <div className="tui-banner tui-banner--kimi" aria-label={surface.cliName}>
        <div className="tui-banner__kimi-top">
          {surface.asciiBanner && (
            <pre className="tui-banner__kimi-mascot" aria-hidden="true">
              {surface.asciiBanner.join("\n")}
            </pre>
          )}
          <div className="tui-banner__meta">
            <div className="tui-banner__line">
              <span className="tui-banner__accent">
                <strong>Welcome to Kimi Code!</strong>
              </span>
            </div>
            {cleanTitle && (
              <div className="tui-banner__line tui-banner__dim">
                <span>{cleanTitle}</span>
              </div>
            )}
          </div>
        </div>
        {(cleanCwd || cleanModel) && (
          <div className="tui-banner__kimi-kv">
            {cleanCwd && (
              <div className="tui-banner__kimi-row">
                <span className="tui-banner__dim">Directory:</span>
                <span>{cleanCwd}</span>
              </div>
            )}
            {cleanModel && (
              <div className="tui-banner__kimi-row">
                <span className="tui-banner__dim">Model:</span>
                <span>{cleanModel}</span>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  if (surface.id === "pi-tui") {
    const meta = [cleanModel, cleanCwd, cleanTitle].filter(Boolean).join(" · ");
    return (
      <div className="tui-banner tui-banner--pi" aria-label={surface.cliName}>
        <span className="tui-banner__accent">
          <strong>{surface.cliCommand}</strong>
        </span>
        {meta && <span className="tui-banner__dim">{meta}</span>}
      </div>
    );
  }

  // DeepSeek Harness / GLM Code box header
  const sub = [cleanCwd, cleanTitle].filter(Boolean).join(" · ");
  return (
    <div className="tui-banner tui-banner--box" aria-label={surface.cliName}>
      <div className="tui-banner__row">
        <strong>{surface.cliName}</strong>
        <span className="tui-banner__dim">{surface.cliCommand}</span>
        {cleanModel && <span className="tui-banner__dim">· {cleanModel}</span>}
      </div>
      {sub && <div className="tui-banner__sub tui-banner__dim">{sub}</div>}
    </div>
  );
}
