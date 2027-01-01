import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import type { Language } from "../../lib/l10n";

/** Desktop copy; SwiftUI parity unless superseded by the connected-apps product contract. */
export const appsCopy = {
  // MacMainNavigation.swift:1098
  railRow: (l: Language) => desktopI18n(l).t("connected-apps.directory.connectApps"),
  // NextConnectedAppsView.swift:34-55
  back: (l: Language) => desktopI18n(l).t("connected-apps.directory.back"),
  customTitle: (l: Language) => desktopI18n(l).t("connected-apps.directory.customTitle"),
  yourApps: (l: Language) => desktopI18n(l).t("connected-apps.directory.yourApps"),
  title: (l: Language) => desktopI18n(l).t("connected-apps.directory.connectApps"),
  connectedCount: (l: Language, n: number) => desktopI18n(l).t("connected-apps.directory.connectedCount", { count: n }),
  close: (l: Language) => desktopI18n(l).t("text.close"),
  initialLoadError: (l: Language) => desktopI18n(l).t("connected-apps.directory.initialLoadError"),
  cachedRefreshError: (l: Language) => desktopI18n(l).t("connected-apps.directory.cachedRefreshError"),
  dismissError: (l: Language) => desktopI18n(l).t("connected-apps.directory.dismissError"),
  cancelSignIn: (l: Language) => desktopI18n(l).t("connected-apps.directory.cancelSignIn"),
  // :81-83
  removeTitle: (l: Language) => desktopI18n(l).t("connected-apps.directory.removeTitle"),
  removeAction: (l: Language) => desktopI18n(l).t("connected-apps.directory.removeAction"),
  removeMessage: (l: Language) =>
    desktopI18n(l).t("connected-apps.directory.removeMessage"),
  // :87-113
  search: (l: Language) => desktopI18n(l).t("connected-apps.directory.search"),
  all: (l: Language) => desktopI18n(l).t("usage.all"),
  more: (l: Language) => desktopI18n(l).t("text.nextingAgentFolderMore"),
  recommended: (l: Language) => desktopI18n(l).t("connected-apps.directory.recommended"),
  seeAll: (l: Language, n: number) => desktopI18n(l).t("connected-apps.directory.seeAll", { count: n }),
  noResults: (l: Language) => desktopI18n(l).t("connected-apps.directory.noResults"),
  footer: (l: Language) => desktopI18n(l).t("connected-apps.directory.footer"),
  addCustom: (l: Language) => desktopI18n(l).t("connected-apps.directory.addCustom"),
  // :183-189
  documentation: (l: Language) => desktopI18n(l).t("connected-apps.directory.documentation"),
  detailLead: (l: Language) => desktopI18n(l).t("connected-apps.directory.detailLead"),
  accounts: (l: Language) => desktopI18n(l).t("connected-apps.directory.accounts"),
  noAccounts: (l: Language) => desktopI18n(l).t("connected-apps.directory.noAccounts"),
  useComputer: (l: Language) => desktopI18n(l).t("connected-apps.directory.useComputer"),
  loopbackGuide: (l: Language) => desktopI18n(l).t("connected-apps.directory.loopbackGuide"),
  connectAccount: (l: Language) => desktopI18n(l).t("connected-apps.directory.connectAccount"),
  // :198-199
  noneAdded: (l: Language) => desktopI18n(l).t("connected-apps.directory.noneAdded"),
  browse: (l: Language) => desktopI18n(l).t("connected-apps.directory.browse"),
  // :208-214
  connectedTitle: (l: Language, name: string) => desktopI18n(l).t("connected-apps.directory.connectedTitle", { name }),
  connectedLead: (l: Language) => desktopI18n(l).t("connected-apps.directory.connectedLead"),
  connectedMeta: (l: Language, label: string, tools: number) => desktopI18n(l).t("connected-apps.directory.connectedMeta", { label, tools }),
  backToConversation: (l: Language) => desktopI18n(l).t("connected-apps.directory.backToConversation"),
  viewConnection: (l: Language) => desktopI18n(l).t("connected-apps.directory.viewConnection"),
  // :231-244
  signIn: (l: Language) => desktopI18n(l).t("text.passwordSignIn"),
  reconnect: (l: Language) => desktopI18n(l).t("connected-apps.directory.reconnect"),
  disconnect: (l: Language) => desktopI18n(l).t("network.disconnect"),
  newToken: (l: Language) => desktopI18n(l).t("connected-apps.directory.newToken"),
  saveAndConnect: (l: Language) => desktopI18n(l).t("connected-apps.directory.saveAndConnect"),
  cancel: (l: Language) => desktopI18n(l).t("common.cancel"),
  rowError: (l: Language) => desktopI18n(l).t("connected-apps.directory.rowError"),
  tools: (l: Language, n: number) => desktopI18n(l).t("connected-apps.directory.tools", { count: n }),
  // :252-268
  appName: (l: Language) => desktopI18n(l).t("connected-apps.directory.appName"),
  accountLabel: (l: Language) => desktopI18n(l).t("connected-apps.directory.accountLabel"),
  authentication: (l: Language) => desktopI18n(l).t("connected-apps.directory.authentication"),
  accessToken: (l: Language) => desktopI18n(l).t("connected-apps.directory.accessToken"),
  noAuth: (l: Language) => desktopI18n(l).t("connected-apps.directory.noAuth"),
  connect: (l: Language) => desktopI18n(l).t("connected-apps.directory.connect"),
} as const;
