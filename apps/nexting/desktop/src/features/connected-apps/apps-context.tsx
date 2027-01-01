import { createContext } from "react";
import type { ConnectedAppsController, ConnectedAppsState } from "./apps-controller";

/** One account-owned snapshot for the directory and every visible authorization receipt. */
export const AppsContext = createContext<{
  state: ConnectedAppsState;
  controller: ConnectedAppsController;
  open: () => void;
} | null>(null);
