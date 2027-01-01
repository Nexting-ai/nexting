// Only used from a checkout. The shared folder lives at the repository root,
// wherever this package sits below it.
import { existsSync } from "node:fs";

export const receipt = ["../../../", "../../../../../"]
  .map((up) => new URL(up + "shared/agent-observation/turn-receipt.mjs", import.meta.url))
  .find((file) => existsSync(file));
