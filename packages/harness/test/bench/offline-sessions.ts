import { vi } from "vitest";
import * as isolation from "../../src/bench/isolation.js";

// These offline usage fixtures own a pre-existing transcript and a fake CLI.
// Never point them at a developer profile or change the production resume policy.
export function offlineSessions(ownDirectories = true) {
  const create = isolation.createBenchIsolation;
  return vi.spyOn(isolation, "createBenchIsolation").mockImplementation(options => {
    const store = create(options);
    store.sessions.has = () => true;
    if (ownDirectories) store.homes.get = () => {
      const root = options.codexHome ?? options.claudeConfigDir;
      if (!root) throw Error("missing fixture directory");
      return { codexHome: root, claudeConfigDir: root };
    };
    return store;
  });
}
