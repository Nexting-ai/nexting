import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test } from "vitest";
import { claudeLogin, codexLogin, cursorLogin } from "../../src/scheduler-runners/quota-login.js";

const now = 1_800_000_000_000;
let home: string;
beforeEach(() => { home = mkdtempSync(path.join(tmpdir(), "login-evidence-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

function save(file: string, value: unknown) {
  const dest = path.join(home, file);
  mkdirSync(path.dirname(dest), { recursive: true });
  writeFileSync(dest, JSON.stringify(value));
}

function token(data: object): string {
  return "header." + Buffer.from(JSON.stringify(data)).toString("base64url") + ".fixture";
}

test("Claude binds an account and organization from the selected OAuth record only", async () => {
  const accountUuid = "11111111-2222-4333-8444-555555555555";
  const organizationUuid = "66666666-7777-4888-8999-000000000000";
  const selected = { accessToken: "selected", subscriptionType: "pro", accountUuid, organizationUuid, expiresAt: now + 60_000 };
  save(".claude.json", { oauthAccount: { accountUuid, organizationUuid } });
  save(".claude/.credentials.json", { claudeAiOauth: { ...selected, accessToken: "other" } });
  const read = (oauth: object) => claudeLogin({
    readKeychain: async () => JSON.stringify({ claudeAiOauth: oauth }),
  }, home, {}, now);
  expect((await read(selected)).info).toEqual({ plan: "Pro", planSource: "cache", identitySource: "cache" });
  for (const oauth of [{ ...selected, organizationUuid: undefined }, { ...selected, accountUuid: "invalid" }]) {
    expect((await read(oauth)).info?.identitySource).toBeUndefined();
  }
  expect((await read({ ...selected, expiresAt: now })).info).toBeUndefined();
  expect((await claudeLogin({}, home, { CLAUDE_CODE_OAUTH_TOKEN: "other" }, now)).info).toBeUndefined();
});

test("Codex requires both active claims and ignores stale dates in an older ID token", async () => {
  const auth = { user_id: "user-one", chatgpt_account_id: "workspace", chatgpt_plan_type: "business" };
  const read = async (fields: object, account = "workspace", exp = now / 1000 + 120) => {
    const claim = "https://api.openai.com/auth";
    save("auth.json", { tokens: {
      account_id: account,
      access_token: token({ exp, [claim]: fields }),
      id_token: token({ exp: now / 1000 - 120, [claim]: {
        ...auth, chatgpt_subscription_active_until: "2021-02-01T00:00:00Z",
      } }),
    } });
    return codexLogin(home, false, now);
  };
  expect((await read(auth)).info).toEqual({ plan: "Business", planSource: "cache", identitySource: "cache" });
  expect((await read({ ...auth, user_id: undefined })).info?.identitySource).toBeUndefined();
  expect((await read({ ...auth, chatgpt_account_id: undefined })).info?.identitySource).toBeUndefined();
  expect((await read(auth, "different")).error).toBe("account_changed");
  expect((await read(auth, "workspace", now / 1000)).error).toBe("token_expired");
});

test("Cursor requires matching ownership, even for rotated tokens and other profiles", async () => {
  const dir = path.join(home, "Library/Application Support/Cursor/User/globalStorage");
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, "state.vscdb"));
  try {
    db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
    const put = db.prepare("INSERT INTO ItemTable VALUES (?, ?)");
    put.run("cursorAuth/stripeMembershipType", "pro");
    put.run("cursorAuth/stripeMembershipAuthId", "issuer|member");
    put.run("cursorAuth/accessToken", token({ sub: "issuer|other" }));
    put.run("cursorAuth/cachedEmail", "unbound");
  } finally { db.close(); }
  const read = (selected: string) => cursorLogin({ platform: "darwin", now: () => now, cursorToken: async () => selected }, home, {});
  const info = (await read(token({ sub: "issuer|member", exp: now / 1000 + 60 }))).info;
  expect(info).toEqual({ plan: "Pro", planSource: "cache", identitySource: "cache" });
  expect((await read(token({ sub: "issuer|other" }))).info).toBeUndefined();
  expect((await read("opaque")).info).toBeUndefined();
  expect((await read(token({ sub: "issuer|member", exp: 1 }))).info).toBeUndefined();
});

test("Cursor never attaches a legacy membership label to a conflicting file owner", async () => {
  const accessToken = token({ sub: "provider|one" });
  save(".cursor/auth.json", { accessToken, authId: "provider|two", membershipType: "pro" });
  const login = await cursorLogin({ home }, home, {});
  expect(login.info?.plan).toBeUndefined();
  expect(login.info?.identitySource).toBeUndefined();
});
