import {
  isManagedCliEngine,
  type ManagedCliEngine,
} from "../../../../../shared/managed-pty/src/engine-profiles";

// The daemon can launch these workbench engines without shell keystrokes.
export function managedEngine(engine: string): engine is ManagedCliEngine {
  return isManagedCliEngine(engine);
}
