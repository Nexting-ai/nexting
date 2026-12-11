import { describe, expect, it } from "vitest";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  acquireUserLock,
  posixUserLockCommand,
  windowsUserLockPipe,
} from "../src/platform/user-lock.js";

describe("per-user supervisor lock", () => {
  it("locks an inherited descriptor in the supervisor process on macOS", () => {
    expect(posixUserLockCommand(3, "darwin")).toEqual({
      command: "/usr/bin/lockf",
      arguments: ["-s", "-t", "0", "3"],
      busyExitCodes: new Set([75]),
    });
  });

  it("waits for the occupant to release during supervisor handoff", () => {
    expect(posixUserLockCommand(3, "darwin", 15)).toEqual({
      command: "/usr/bin/lockf",
      arguments: ["-s", "-t", "15", "3"],
      busyExitCodes: new Set([75]),
    });
  });

  it("uses a stable per-user Windows named pipe", () => {
    const first = windowsUserLockPipe(
      "D:\\Users\\example\\.nexting\\desktop-supervisor.lock",
    );
    const same = windowsUserLockPipe(
      "d:\\users\\EXAMPLE\\.nexting\\desktop-supervisor.lock",
    );
    const another = windowsUserLockPipe(
      "D:\\Users\\alice\\.nexting\\desktop-supervisor.lock",
    );

    expect(first).toBe(same);
    expect(first).toMatch(
      /^\\\\\.\\pipe\\nexting-desktop-supervisor-[a-f0-9]{32}$/,
    );
    expect(another).not.toBe(first);
  });

  it.runIf(process.platform === "win32")(
    "does not let a pipe client block release",
    async () => {
      const home = await mkdtemp(path.join(tmpdir(), "nexting-windows-lock-"));
      const lockPath = path.join(home, ".nexting", "desktop-supervisor.lock");
      try {
        const release = await acquireUserLock({ home });
        expect(release).not.toBeNull();

        const client = net.createConnection(windowsUserLockPipe(lockPath));
        await once(client, "connect");
        await release?.();

        const second = await acquireUserLock({ home });
        expect(second).not.toBeNull();
        await second?.();
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    1_000,
  );

  it("rejects a second owner and allows acquisition after release", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "nexting-lock-"));
    try {
      const first = await acquireUserLock({ home });
      expect(first).not.toBeNull();
      expect(await acquireUserLock({ home })).toBeNull();

      await first?.();

      const second = await acquireUserLock({ home });
      expect(second).not.toBeNull();
      await second?.();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("ignores stale metadata and elects exactly one concurrent owner", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "nexting-stale-lock-"));
    const lockPath = path.join(home, ".nexting", "desktop-supervisor.lock");
    try {
      await mkdir(path.dirname(lockPath), { recursive: true });
      await writeFile(
        lockPath,
        JSON.stringify({ pid: 42_424, createdAt: "2020-01-01T00:00:00.000Z" }),
      );
      await writeFile(`${lockPath}.recovery`, "interrupted-old-takeover");

      const contenders = await Promise.all([
        acquireUserLock({ home }),
        acquireUserLock({ home }),
        acquireUserLock({ home }),
      ]);
      const owners = contenders.filter((release) => release !== null);

      expect(owners).toHaveLength(1);
      await owners[0]?.();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
