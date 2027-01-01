/** Wire types of the harness `/apps` snapshot (NextConnectedAppsModel.swift:6-65). */
export type AppDefinition = {
  id: string; name: string; category: string; description: string; descriptionZh: string;
  url: string; source: string; color: string; auth: string;
  webAuthorization?: boolean; redirect?: string; featured?: boolean; tokenHint?: string; tokenHintZh?: string;
};
export type AppCategory = { id: string; name: string; nameZh: string; overflow?: boolean };
export type AppTool = { descriptorDigest?: string; name: string; description: string; readOnly: boolean };
export type AppConnection = {
  id: string; appId: string; name: string; label: string; url: string; auth: string; state: string;
  toolCount: number; checkedAt: number | null; error: string | null; tools: AppTool[];
  /** Last Cloud observation without a verified live session (older servers omit it). */
  stale?: boolean;
  authorization?: { id: string; url: string; expiresAt: string; status: "pending" | "verifying" };
};
export type AppsResponse = {
  catalog: AppDefinition[]; categories: AppCategory[] | null; connections: AppConnection[];
  authorizationId?: string | null; authorizationProtected?: boolean;
  id: string | null; authorizationUrl: string | null; redirectKind: string | null; authStatus: string | null;
};
/** The action dictionary SwiftUI posts to `/apps/action` (`[String: String]`). */
export type AppsAction = Record<string, string>;

type Json = Record<string, unknown>;
const invalid = (): never => {
  throw new Error("apps_invalid_response");
};
const record = (value: unknown): Json => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : invalid());
const text = (row: Json, key: string): string => (typeof row[key] === "string" ? (row[key] as string) : invalid());
const optionalText = (row: Json, key: string): string | undefined => {
  const value = row[key];
  if (value === undefined || value === null) return undefined;
  return typeof value === "string" ? value : invalid();
};
const nullableText = (row: Json, key: string): string | null => optionalText(row, key) ?? null;
const list = <T>(value: unknown, item: (raw: unknown) => T): T[] => (Array.isArray(value) ? value.map(item) : invalid());

function definition(raw: unknown): AppDefinition {
  const row = record(raw);
  const featured = row.featured;
  if (featured !== undefined && featured !== null && typeof featured !== "boolean") invalid();
  const result: AppDefinition = {
    id: text(row, "id"), name: text(row, "name"), category: text(row, "category"), description: text(row, "description"),
    descriptionZh: text(row, "descriptionZh"), url: text(row, "url"), source: text(row, "source"), color: text(row, "color"), auth: text(row, "auth"),
  };
  if (typeof featured === "boolean") result.featured = featured;
  if (typeof row.webAuthorization === "boolean") result.webAuthorization = row.webAuthorization;
  const redirect = optionalText(row, "redirect");
  if (redirect !== undefined) result.redirect = redirect;
  const hint = optionalText(row, "tokenHint");
  const hintZh = optionalText(row, "tokenHintZh");
  if (hint !== undefined) result.tokenHint = hint;
  if (hintZh !== undefined) result.tokenHintZh = hintZh;
  return result;
}

function category(raw: unknown): AppCategory {
  const row = record(raw);
  const overflow = row.overflow;
  if (overflow !== undefined && overflow !== null && typeof overflow !== "boolean") invalid();
  const result: AppCategory = { id: text(row, "id"), name: text(row, "name"), nameZh: text(row, "nameZh") };
  if (typeof overflow === "boolean") result.overflow = overflow;
  return result;
}

function tool(raw: unknown): AppTool {
  const row = record(raw);
  if (typeof row.readOnly !== "boolean") invalid();
  return { descriptorDigest: typeof row.descriptorDigest === "string" ? row.descriptorDigest : undefined, name: text(row, "name"), description: text(row, "description"), readOnly: row.readOnly as boolean };
}

function authorization(raw: unknown): AppConnection["authorization"] {
  if (raw === undefined || raw === null) return undefined;
  const row = record(raw), url = new URL(text(row, "url"));
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/api/v1/apps/authorize" || !Number.isFinite(Date.parse(text(row, "expiresAt"))))
    return invalid();
  if (row.status !== "pending" && row.status !== "verifying") return invalid();
  return { id: text(row, "id"), url: url.href, expiresAt: text(row, "expiresAt"), status: row.status };
}

function connection(raw: unknown): AppConnection {
  const row = record(raw);
  if (typeof row.toolCount !== "number" || !Number.isFinite(row.toolCount)) invalid();
  if (row.stale !== undefined && typeof row.stale !== "boolean") invalid();
  const checked = row.checkedAt;
  if (checked !== undefined && checked !== null && typeof checked !== "number") invalid();
  return {
    id: text(row, "id"), appId: text(row, "appId"), name: text(row, "name"), label: text(row, "label"), url: text(row, "url"),
    auth: text(row, "auth"), state: text(row, "state"), toolCount: row.toolCount as number,
    checkedAt: typeof checked === "number" ? checked : null, error: nullableText(row, "error"), tools: list(row.tools, tool),
    ...(typeof row.stale === "boolean" ? { stale: row.stale } : {}),
    ...(row.authorization ? { authorization: authorization(row.authorization) } : {}),
  };
}

/** `JSONDecoder().decode(NextAppsResponse.self, …)`: required fields must be present and typed. */
export function parseAppsResponse(raw: unknown): AppsResponse {
  const row = record(raw);
  return {
    catalog: list(row.catalog, definition),
    categories: row.categories === undefined || row.categories === null ? null : list(row.categories, category),
    connections: list(row.connections, connection),
    id: nullableText(row, "id"),
    authorizationUrl: nullableText(row, "authorizationUrl"),
    authorizationId: nullableText(row, "authorizationId"),
    authorizationProtected: row.authorizationProtected === true,
    redirectKind: nullableText(row, "redirectKind"),
    authStatus: nullableText(row, "authStatus"),
  };
}

/** `NextAppsAuthStatus`: the `awaitAuth` answer; `pending` carries no snapshot. */
export function parseAuthStatus(raw: unknown): string | null {
  return nullableText(record(raw), "authStatus");
}
