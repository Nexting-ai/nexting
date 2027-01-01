import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, symlink, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type HermesBridgeConfig } from "../src/config.js";
import { DEFAULT_RELAY_URL } from "../src/product.js";

const VALID: HermesBridgeConfig = {
  relayToken: "test-relay-token-0123456789abcdef",
  subdomain: "h-testuser",
  providerBaseURL: "http://127.0.0.1:11434",
  relayUrl: "wss://relay.example.test",
};

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "hermes-config-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeConfig(
  dir: string,
  value: unknown,
  mode = 0o600,
): Promise<string> {
  const path = join(dir, "config.json");
  const body = typeof value === "string" ? value : JSON.stringify(value);
  await writeFile(path, body, { mode });
  await chmod(path, mode);
  return path;
}

async function expectReject(path: string, pattern: RegExp): Promise<void> {
  await assert.rejects(loadConfig(path), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, pattern);
    return true;
  });
}

test("accepts a valid minimal config", async () => {
  await withTempDir(async (dir) => {
    const path = await writeConfig(dir, VALID);
    const config = await loadConfig(path);
    assert.equal(config.relayToken, VALID.relayToken);
    assert.equal(config.subdomain, VALID.subdomain);
    assert.equal(config.providerBaseURL, VALID.providerBaseURL);
    assert.equal(config.providerPort, 11434);
    assert.equal(config.apiKey, undefined);
    assert.equal(config.model, undefined);
    assert.equal(config.relayUrl, VALID.relayUrl);
  });
});

test("uses the relay of the product when the config names none", async () => {
  await withTempDir(async (dir) => {
    const { relayUrl: _, ...withoutRelay } = VALID;
    const path = await writeConfig(dir, withoutRelay);
    if (DEFAULT_RELAY_URL === undefined) {
      await expectReject(path, /relayUrl/);
    } else {
      assert.equal((await loadConfig(path)).relayUrl, DEFAULT_RELAY_URL);
    }
  });
});

test("accepts localhost and [::1] loopback provider URLs", async () => {
  await withTempDir(async (dir) => {
    const local = await writeConfig(dir, {
      ...VALID,
      providerBaseURL: "http://localhost:8080",
    });
    assert.equal((await loadConfig(local)).providerPort, 8080);
  });
  await withTempDir(async (dir) => {
    const v6 = await writeConfig(dir, {
      ...VALID,
      providerBaseURL: "http://[::1]:9090",
    });
    assert.equal((await loadConfig(v6)).providerPort, 9090);
  });
});

test("accepts optional apiKey, model, and relayUrl", async () => {
  await withTempDir(async (dir) => {
    const path = await writeConfig(dir, {
      ...VALID,
      apiKey: "sk-test-key",
      model: "qwen3:8b",
      relayUrl: "ws://127.0.0.1:9999",
    });
    const config = await loadConfig(path);
    assert.equal(config.apiKey, "sk-test-key");
    assert.equal(config.model, "qwen3:8b");
    assert.equal(config.relayUrl, "ws://127.0.0.1:9999");
  });
});

test("rejects a symlink config path", async () => {
  await withTempDir(async (dir) => {
    const real = await writeConfig(dir, VALID);
    const link = join(dir, "link.json");
    await symlink(real, link);
    await expectReject(link, /symlink/i);
  });
});

test("rejects a missing config file", async () => {
  await withTempDir(async (dir) => {
    await expectReject(join(dir, "nope.json"), /not found|read/i);
  });
});

test("rejects a directory as config", async () => {
  await withTempDir(async (dir) => {
    await expectReject(dir, /regular file/i);
  });
});

test("rejects files larger than 64 KiB", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "big.json");
    await writeFile(path, " ".repeat(64 * 1024 + 1), { mode: 0o600 });
    await expectReject(path, /too large|64/i);
  });
});

test("rejects group/world-readable permissions", async () => {
  await withTempDir(async (dir) => {
    const path = await writeConfig(dir, VALID, 0o644);
    await expectReject(path, /permission/i);
  });
});

test("rejects group-executable permissions", async () => {
  await withTempDir(async (dir) => {
    const path = await writeConfig(dir, VALID, 0o610);
    await expectReject(path, /permission/i);
  });
});

test("rejects non-loopback provider URLs", async () => {
  await withTempDir(async (dir) => {
    const path = await writeConfig(dir, {
      ...VALID,
      providerBaseURL: "http://192.168.1.10:11434",
    });
    await expectReject(path, /loopback/i);
  });
});

test("rejects https provider URLs", async () => {
  await withTempDir(async (dir) => {
    const path = await writeConfig(dir, {
      ...VALID,
      providerBaseURL: "https://127.0.0.1:11434",
    });
    await expectReject(path, /http|loopback|protocol/i);
  });
});

test("rejects invalid provider ports", async () => {
  await withTempDir(async (dir) => {
    const path = await writeConfig(dir, {
      ...VALID,
      providerBaseURL: "http://127.0.0.1:0",
    });
    await expectReject(path, /port/i);
  });
});

test("rejects an empty relay token without leaking it", async () => {
  await withTempDir(async (dir) => {
    const path = await writeConfig(dir, { ...VALID, relayToken: "  " });
    await expectReject(path, /relayToken/i);
  });
});

test("rejects an empty subdomain", async () => {
  await withTempDir(async (dir) => {
    const path = await writeConfig(dir, { ...VALID, subdomain: "" });
    await expectReject(path, /subdomain/i);
  });
});

test("rejects malformed JSON", async () => {
  await withTempDir(async (dir) => {
    const path = await writeConfig(dir, "{not json");
    await expectReject(path, /JSON|parse/i);
  });
});

test("rejects non-object JSON", async () => {
  await withTempDir(async (dir) => {
    const path = await writeConfig(dir, "[1,2,3]");
    await expectReject(path, /object/i);
  });
});

test("rejects wrong-typed fields", async () => {
  await withTempDir(async (dir) => {
    const path = await writeConfig(dir, { ...VALID, relayToken: 42 });
    await expectReject(path, /relayToken/i);
  });
});

test("rejects a non-ws relayUrl", async () => {
  await withTempDir(async (dir) => {
    const path = await writeConfig(dir, {
      ...VALID,
      relayUrl: "https://relay.example.test",
    });
    await expectReject(path, /relayUrl|ws/i);
  });
});

test("rejects ws:// relayUrl on non-loopback hosts", async () => {
  await withTempDir(async (dir) => {
    const path = await writeConfig(dir, {
      ...VALID,
      relayUrl: "ws://example.com:9000",
    });
    await expectReject(path, /wss|loopback|unencrypt|cleartext/i);
  });
  await withTempDir(async (dir) => {
    const path = await writeConfig(dir, {
      ...VALID,
      relayUrl: "ws://192.168.1.10:9000",
    });
    await expectReject(path, /wss|loopback|unencrypt|cleartext/i);
  });
});

test("accepts ws:// relayUrl on loopback hosts", async () => {
  for (const relayUrl of [
    "ws://127.0.0.1:9999",
    "ws://localhost:9999",
    "ws://[::1]:9999",
  ]) {
    await withTempDir(async (dir) => {
      const path = await writeConfig(dir, { ...VALID, relayUrl });
      const config = await loadConfig(path);
      assert.equal(config.relayUrl, relayUrl);
    });
  }
});

test("accepts wss:// relayUrl on non-loopback hosts", async () => {
  await withTempDir(async (dir) => {
    const path = await writeConfig(dir, {
      ...VALID,
      relayUrl: "wss://relay.example.com",
    });
    const config = await loadConfig(path);
    assert.equal(config.relayUrl, "wss://relay.example.com");
  });
});

test("rejects a providerBaseURL with a path component", async () => {
  await withTempDir(async (dir) => {
    const path = await writeConfig(dir, {
      ...VALID,
      providerBaseURL: "http://127.0.0.1:11434/v1",
    });
    await expectReject(path, /path/i);
  });
});

test("error messages never contain secret values", async () => {
  await withTempDir(async (dir) => {
    const secretToken = "super-secret-token-value-xyz";
    const secretKey = "sk-super-secret-api-key-abc";
    const path = await writeConfig(dir, {
      relayToken: secretToken,
      subdomain: "",
      providerBaseURL: "http://example.com:1",
      apiKey: secretKey,
    });
    await assert.rejects(loadConfig(path), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!error.message.includes(secretToken));
      assert.ok(!error.message.includes(secretKey));
      return true;
    });
  });
});

test("pipe secrets win over file secrets", async () => {
  await withTempDir(async (dir) => {
    const path = await writeConfig(dir, { ...VALID, apiKey: "file-key" });
    const config = await loadConfig(path, {
      pipe: true,
      relayToken: "pipe-token",
      apiKey: "pipe-key",
    });
    assert.equal(config.relayToken, "pipe-token");
    assert.equal(config.apiKey, "pipe-key");
    const noKey = await loadConfig(path, { pipe: true, relayToken: "t" });
    assert.equal(noKey.apiKey, undefined);
  });
});

test("a token-free file loads when the pipe has the token", async () => {
  await withTempDir(async (dir) => {
    const { relayToken: _omit, ...rest } = VALID;
    const path = await writeConfig(dir, rest);
    const config = await loadConfig(path, { pipe: true, relayToken: "p" });
    assert.equal(config.relayToken, "p");
  });
});

test("a pipe without a token is a ConfigError even if the file has one", async () => {
  await withTempDir(async (dir) => {
    const path = await writeConfig(dir, VALID);
    await assert.rejects(
      loadConfig(path, { pipe: true }),
      (e: unknown) => e instanceof Error && e.name === "ConfigError",
    );
  });
});

test("no pipe keeps the legacy file behaviour", async () => {
  await withTempDir(async (dir) => {
    const path = await writeConfig(dir, VALID);
    const config = await loadConfig(path, { pipe: false });
    assert.equal(config.relayToken, VALID.relayToken);
    const { relayToken: _omit, ...rest } = VALID;
    const bare = await writeConfig(dir, rest);
    await expectReject(bare, /relayToken/);
  });
});
