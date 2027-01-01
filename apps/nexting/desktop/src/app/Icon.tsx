import { createElement, type SVGProps } from "react";
import { NextMark } from "../features/next-figure/NextMark";
import { lucideIcons, type LucideName } from "../../../../../shared/lucide/icons";

/** Toolbar glyphs use Lucide. Next has a dedicated brand mark. */
const aliases = {
  trash: "trash-2",
  clock: "clock",
  info: "info",
  laptop: "laptop",
  file: "file-text",
  terminal: "terminal",
  pencil: "square-pen",
  checklist: "list-checks",
  tool: "wrench",
  photo: "image",
  plus: "plus",
  chevron: "chevron-down",
  close: "x",
  search: "search",
  folder: "folder",
  send: "arrow-up",
  sidebar: "panel-left",
  history: "audio-lines",
  activity: "history",
  devices: "monitor-smartphone",
  agents: "layout-grid",
  settings: "settings",
  chat: "message-square",
  pin: "pin",
  archive: "archive",
  more: "ellipsis",
  copy: "copy",
  stop: "square",
  back: "chevron-left",
  check: "check",
  globe: "globe",
  privacy: "eye-off",
  refresh: "refresh-cw",
  filter: "sliders-horizontal",
  thumbUp: "thumbs-up",
  thumbDown: "thumbs-down",
  attachment: "paperclip",
  downloadLine: "download",
  downloadCircle: "download",
  checkCircle: "circle-check",
  alertCircle: "circle-alert",
  grid: "layout-grid",
  link: "link",
  help: "circle-help",
} as const satisfies Record<string, LucideName>;
export type IconName = keyof typeof aliases | "next" | LucideName;
export default function Icon({
  name,
  size = 18,
  className,
  style,
  filledPathClassName,
  ...props
}: { name: IconName; size?: number; filledPathClassName?: string } & Omit<
  SVGProps<SVGSVGElement>,
  "name"
>) {
  if (name === "next") {
    return <NextMark {...props} size={size} className={className} style={style} />;
  }
  const key = Object.hasOwn(aliases, name)
    ? aliases[name as keyof typeof aliases]
    : (name as LucideName);
  const shapes: ReadonlyArray<readonly [string, Record<string, string>]> = lucideIcons[key];
  const filledIndex = filledPathClassName
    ? shapes.findIndex(
        ([tag, attributes]) => tag === "path" && "d" in attributes && /z$/i.test(attributes.d),
      )
    : -1;
  return (
    <svg
      {...props}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={["lucide-icon", `lucide-${key}`, className].filter(Boolean).join(" ")}
      style={{
        ...style,
        fill: "none",
        stroke: "currentColor",
        strokeWidth: style?.strokeWidth ?? "var(--nexting-icon-stroke-width, 2)",
      }}
    >
      {shapes.map(([tag, attributes], index) =>
        createElement(tag, {
          ...attributes,
          key: index,
          ...(index === filledIndex
            ? { className: filledPathClassName, fill: "currentColor" }
            : {}),
        }),
      )}
    </svg>
  );
}
