import { createHash } from "node:crypto";

/** Extract local credential identity (official login or App-owned auth reply).
 * This is not JWT verification, proof of runtime admission, or remote authentication.
 * Return no email, access token or refresh token; rotated tokens keep one scope.
 */
export function codexAppAccountScope(response: unknown): string | null {
  if (!response || typeof response !== "object") return null;
  const value = response as Record<string, unknown>;
  if (value.authMethod !== "chatgpt" && value.authMethod !== "chatgptAuthTokens") return null;
  if (typeof value.authToken !== "string") return null;
  try {
    const part = value.authToken.split(".")[1];
    if (!part) return null;
    const claims = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    const auth = claims?.["https://api.openai.com/auth"];
    const account = auth?.chatgpt_account_id ?? auth?.account_id;
    const user = auth?.user_id ?? auth?.chatgpt_user_id;
    if (typeof account !== "string" || !account || typeof user !== "string" || !user) return null;
    return createHash("sha256").update(JSON.stringify([account, user])).digest("hex");
  } catch {
    return null;
  }
}
