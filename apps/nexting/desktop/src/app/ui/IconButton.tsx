import { forwardRef, type ComponentPropsWithoutRef } from "react";
import Icon, { type IconName } from "../Icon";

type Props = Omit<ComponentPropsWithoutRef<"button">, "children" | "aria-label"> & {
  icon: IconName;
  label: string;
  iconSize?: number;
  compact?: boolean;
};

/** An icon-only action with the desktop control hit area and a native tooltip. */
const IconButton = forwardRef<HTMLButtonElement, Props>(function IconButton({
  icon, label, iconSize = 18, compact = false, className, title = label, type = "button", ...props
}, ref) {
  const classes = ["ctl", compact && "ctl--sm", "ctl--icon", className].filter(Boolean).join(" ");
  return (
    <button {...props} ref={ref} type={type} className={classes} aria-label={label} title={title}>
      <Icon name={icon} size={iconSize} />
    </button>
  );
});

export default IconButton;
