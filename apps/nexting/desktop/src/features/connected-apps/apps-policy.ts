import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import type { Language } from "../../lib/l10n";
import type { AppCategory, AppDefinition } from "./apps-types";

/** Foundation `capitalized`: first letter of every word upper, the rest lower. */
export function capitalized(value: string): string {
  return value.toLowerCase().replace(/(^|[^\p{L}\p{N}])(\p{L})/gu, (_match, before: string, letter: string) => before + letter.toUpperCase());
}

export function categoriesFor(categories: AppCategory[] | null, catalog: AppDefinition[]): AppCategory[] {
  const seen = new Set<string>();
  const result: AppCategory[] = [];
  for (const item of categories ?? []) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    result.push(item);
  }
  for (const app of catalog) {
    if (seen.has(app.category)) continue;
    seen.add(app.category);
    const name = capitalized(app.category);
    result.push({ id: app.category, name, nameZh: name, overflow: categories !== null });
  }
  return result;
}

/** The harness `apps_*` code inside a rejected `computer_request` ("computer_request_failed (403): apps_account_changed"). */
export function appsErrorCode(error: unknown): string | null {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /\b(apps_[a-z_]+)\b/.exec(raw)?.[1] ?? null;
}

export function errorMessage(code: string | null, language: Language): string {
  const { t } = desktopI18n(language);
  switch (code) {
    case "apps_authorization_upgrade_required":
      return t("connected-apps.connection.appsAuthorizationUpgradeRequired");
    case "apps_authorization_verifying":
      return t("connected-apps.connection.appsAuthorizationVerifying");
    case "apps_authorization_changed":
      return t("connected-apps.connection.appsAuthorizationChanged");
    case "apps_result_unconfirmed":
      return t("connected-apps.connection.appsResultUnconfirmed");
    case "apps_sign_in_required":
      return t("connected-apps.connection.appsSignInRequired");
    case "apps_mfa_required":
      return t("connected-apps.connection.appsMfaRequired");
    case "apps_invalid_oauth_callback":
    case "apps_auth_expired":
      return t("connected-apps.connection.appsAuthExpired");
    case "apps_authorization_denied":
      return t("connected-apps.connection.appsAuthorizationDenied");
    case "apps_https_url_required":
    case "apps_public_endpoint_required":
    case "apps_invalid_url":
      return t("connected-apps.connection.appsInvalidUrl");
    case "apps_storage_unreadable":
      return t("connected-apps.connection.appsStorageUnreadable");
    case "apps_account_changed":
      return t("connected-apps.connection.appsAccountChanged");
    case "apps_cloud_unavailable":
      return t("connected-apps.connection.appsCloudUnavailable");
    case "apps_token_required":
      return t("connected-apps.connection.appsTokenRequired");
    case "apps_loopback_only":
      return t("connected-apps.connection.appsLoopbackOnly");
    case "apps_loopback_required":
      return t("connected-apps.connection.appsLoopbackRequired");
    case "apps_loopback_unavailable":
    case "apps_invalid_loopback_redirect":
      return t("connected-apps.connection.appsInvalidLoopbackRedirect");
    case "apps_browser_unavailable":
      return t("connected-apps.connection.appsBrowserUnavailable");
    case "apps_authorization_failed":
    case "apps_invalid_authorization_url":
      return t("connected-apps.connection.appsInvalidAuthorizationUrl");
    default:
      return t("connected-apps.connection.connectionFailedHint");
  }
}
