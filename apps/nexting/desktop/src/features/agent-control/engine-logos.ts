import opencodeLogo from "../../../../../ios/Lite/Assets.xcassets/AgentOpenCodeMark.imageset/opencode.svg";
import antigravityLogo from "../../../../../ios/Lite/Assets.xcassets/AgentAntigravityMark.imageset/antigravity.svg";
import piLogo from "../../../../../ios/Lite/Assets.xcassets/AgentPiMark.imageset/pi.svg";
import kimiLogo from "../../../../../ios/Lite/Assets.xcassets/logo-kimi.imageset/kimi.png";
import type { Engine } from "./agent-types";
import claudeLogo from "../../../../../ios/Lite/Assets.xcassets/AgentClaudeMark.imageset/claude.svg";
import codexLogo from "../../../../../ios/Lite/Assets.xcassets/AgentOpenAIMark.imageset/openai.svg";
import cursorLogo from "../../../../../ios/Lite/Assets.xcassets/AgentCursorMark.imageset/cursor.svg";
import grokLogo from "../../../../../ios/Lite/Assets.xcassets/AgentGrokMark.imageset/grok.svg";

export const ENGINE_LOGO: Record<Engine, string> = {
  claude: claudeLogo,
  codex: codexLogo,
  cursor: cursorLogo,
  grok: grokLogo,
  kimi: kimiLogo,
  opencode: opencodeLogo,
  antigravity: antigravityLogo,
  dsh: new URL("../../../../../ios/Lite/Assets.xcassets/logo-deepseek.imageset/deepseek.svg", import.meta.url).href,
  pi: piLogo,
};
