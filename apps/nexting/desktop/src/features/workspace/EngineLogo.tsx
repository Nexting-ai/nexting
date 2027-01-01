import nextLogo from "../../assets/community.svg";
import geminiLogo from "../../assets/providers/gemini.svg";
import { ENGINE_LOGO } from "../agent-control/engine-logos";
import { engineName, type DispatchEngine } from "../dispatch-bar/dispatch-policy";
export function EngineLogo({
  engine,
  size = 16,
  tooltip = true,
}: {
  engine: DispatchEngine | "gemini";
  size?: number;
  /** Off where the name is already shown in another way on hover. */
  tooltip?: boolean;
}) {
  const isGemini = engine === "gemini";
  const src = isGemini ? geminiLogo : engine === "computer" ? nextLogo : ENGINE_LOGO[engine];
  const label = isGemini ? "Gemini CLI" : engineName(engine);
  return (
    <img
      className="collaboration-logo"
      data-engine={engine}
      width={size}
      height={size}
      src={src}
      alt={label}
      title={tooltip ? label : undefined}
      draggable={false}
    />
  );
}
