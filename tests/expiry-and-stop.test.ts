import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isProcessAlive } from "@vibecontrols/plugin-sdk";
import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

import {
  isTunnelExpired,
  resolveSessionExpiry,
  VibeTunnelsProvider,
  type VibeTunnelsProviderOptions,
} from "../src/provider.js";
import {
  KEY_TUNNELS,
  PROVIDER_NAME,
  STORAGE_NS,
  type TunnelInfo,
} from "../src/types.js";

const spawnedPids: number[] = [];

function spawnDummy(): Bun.Subprocess {
  const proc = Bun.spawn(["sleep", "30"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  spawnedPids.push(proc.pid);
  return proc;
}

function makeProvider(
  initial: Record<string, string> = {},
  options: VibeTunnelsProviderOptions = {},
) {
  const store = new Map<string, string>(Object.entries(initial));
  const storage = {
    get: async (ns: string, key: string) => store.get(`${ns}:${key}`) ?? null,
    set: async (ns: string, key: string, value: string) => {
      store.set(`${ns}:${key}`, value);
    },
    delete: async (ns: string, key: string) => store.delete(`${ns}:${key}`),
    list: async (ns: string) => {
      const prefix = `${ns}:`;
      return [...store.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((k) => k.slice(prefix.length));
    },
  };
  const hostServices = {
    storage,
    logger: undefined,
  } as unknown as HostServices;
  return {
    provider: new VibeTunnelsProvider(hostServices, options),
    store,
  };
}

function seedTunnel(
  overrides: Partial<TunnelInfo> & { id: string },
): TunnelInfo {
  return {
    providerName: PROVIDER_NAME,
    status: "active",
    protocol: "http",
    localPort: 8080,
    localHost: "127.0.0.1",
    url: `https://${overrides.id}.vibetunnels.com`,
    createdAt: new Date(1_000_000).toISOString(),
    ...overrides,
  };
}

describe("BOFF-25831: VibeTunnels PID-based stop & local expiry enforcement", () => {
  const origDir = process.env["VIBECONTROLS_DIR"];
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "vibe-vt-expiry-"));
    process.env["VIBECONTROLS_DIR"] = tempRoot;
  });

  afterEach(() => {
    if (origDir === undefined) delete process.env["VIBECONTROLS_DIR"];
    else process.env["VIBECONTROLS_DIR"] = origDir;
    rmSync(tempRoot, { recursive: true, force: true });
    while (spawnedPids.length > 0) {
      const pid = spawnedPids.pop()!;
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already exited */
      }
    }
  });

  it("resolves explicit expiresAt, falls back to ttlSeconds, and rejects malformed expiresAt", () => {
    const now = Date.parse("2026-12-19T12:00:00.000Z");
    expect(
      resolveSessionExpiry(
        { expiresAt: "2026-12-19T14:00:00Z", ttlSeconds: 30 },
        now,
      ),
    ).toBe("2026-12-19T14:00:00.000Z");
    expect(resolveSessionExpiry({ ttlSeconds: 90 }, now)).toBe(
      "2026-12-19T12:01:30.000Z",
    );
    expect(resolveSessionExpiry({}, now)).toBeUndefined();
    expect(() =>
      resolveSessionExpiry({ expiresAt: "not-a-date" }, now),
    ).toThrow(/Invalid expiresAt/);

    expect(
      isTunnelExpired(
        seedTunnel({ id: "t-exp", expiresAt: "2026-12-19T11:00:00.000Z" }),
        now,
      ),
    ).toBe(true);
    expect(
      isTunnelExpired(
        seedTunnel({
          id: "t-meta",
          metadata: { expiresAt: "2026-12-19T11:00:00.000Z" },
        }),
        now,
      ),
    ).toBe(true);
    expect(
      isTunnelExpired(
        seedTunnel({ id: "t-ok", expiresAt: "2026-12-19T13:00:00.000Z" }),
        now,
      ),
    ).toBe(false);
  });

  it("kills persisted frpc PID on stop() even without an in-memory Subprocess handle", async () => {
    const dummy = spawnDummy();
    const { provider } = makeProvider({
      [`${STORAGE_NS}:${KEY_TUNNELS}`]: JSON.stringify([
        seedTunnel({ id: "vt-restart", pid: dummy.pid }),
      ]),
    });

    await provider.stop("vt-restart");
    await dummy.exited;

    expect(isProcessAlive(dummy.pid)).toBe(false);
    const status = await provider.getStatus("vt-restart");
    expect(status?.status).toBe("stopped");
    expect(status?.pid).toBeUndefined();
  });

  it("keeps status=stopping and retains pid when kill fails, then reconciles when process exits", async () => {
    const alivePids = new Set<number>([88888]);
    const { provider } = makeProvider(
      {
        [`${STORAGE_NS}:${KEY_TUNNELS}`]: JSON.stringify([
          seedTunnel({ id: "vt-stubborn", pid: 88888 }),
        ]),
      },
      {
        killGraceMs: 0,
        isAlive: (pid) => alivePids.has(pid),
        killPid: async () => undefined,
      },
    );

    await expect(provider.stop("vt-stubborn")).rejects.toThrow(
      /still alive: 88888/,
    );
    const stuck = await provider.getStatus("vt-stubborn");
    expect(stuck?.status).toBe("stopping");
    expect(stuck?.pid).toBe(88888);

    alivePids.delete(88888);
    const reconciled = await provider.getStatus("vt-stubborn");
    expect(reconciled?.status).toBe("stopped");
    expect(reconciled?.pid).toBeUndefined();
  });

  it("persists expiresAt on issueSession and refuses start() after expiry", async () => {
    const now = Date.parse("2026-12-19T12:00:00.000Z");
    const { provider } = makeProvider({}, { now: () => now });
    const session = await provider.issueSession({
      protocol: "http",
      localPort: 3005,
      expiresAt: "2026-12-19T11:59:00.000Z",
      metadata: { backendTunnelId: "vt-exp-1" },
      controlPlanePayload: {
        serverAddr: "shard1.vibetunnels.com",
        serverPort: 7000,
        token: ["synth", "tok", "123"].join("-"),
        proxyName: "proxy-vt-exp-1",
        managedHostname: "vt-exp-1.vibetunnels.com",
      },
    });
    expect(session.expiresAt).toBe("2026-12-19T11:59:00.000Z");

    await expect(provider.start("vt-exp-1")).rejects.toThrow(/expired/);
    const after = await provider.getStatus("vt-exp-1");
    expect(after?.status).toBe("stopped");
    expect(after?.metadata?.["expired"]).toBe(true);
    expect(after?.metadata?.["stopReason"]).toBe("expired");
  });

  it("resumeOrphanedTunnels kills expired live PIDs, reaps dead active/stopping records, and starts sweep", async () => {
    const dummyExpired = spawnDummy();
    const { provider } = makeProvider(
      {
        [`${STORAGE_NS}:${KEY_TUNNELS}`]: JSON.stringify([
          seedTunnel({
            id: "vt-exp-live",
            pid: dummyExpired.pid,
            expiresAt: new Date(Date.now() - 5_000).toISOString(),
          }),
          seedTunnel({ id: "vt-dead-active", status: "active", pid: 999991 }),
          seedTunnel({
            id: "vt-dead-stopping",
            status: "stopping",
            pid: 999992,
          }),
        ]),
      },
      { expirySweepIntervalMs: 60_000 },
    );

    try {
      await provider.resumeOrphanedTunnels();
      await dummyExpired.exited;
      expect(isProcessAlive(dummyExpired.pid)).toBe(false);

      const exp = await provider.getStatus("vt-exp-live");
      expect(exp?.status).toBe("stopped");
      expect(exp?.metadata?.["stopReason"]).toBe("expired");

      const deadActive = await provider.getStatus("vt-dead-active");
      expect(deadActive?.status).toBe("stopped");
      expect(deadActive?.pid).toBeUndefined();

      const deadStopping = await provider.getStatus("vt-dead-stopping");
      expect(deadStopping?.status).toBe("stopped");
      expect(deadStopping?.pid).toBeUndefined();
    } finally {
      provider.detachAll();
    }
  });

  it("stopAll() kills persisted PIDs even when not tracked in memory", async () => {
    const dummy1 = spawnDummy();
    const dummy2 = spawnDummy();
    const { provider } = makeProvider({
      [`${STORAGE_NS}:${KEY_TUNNELS}`]: JSON.stringify([
        seedTunnel({
          id: "vt-persisted-active",
          status: "active",
          pid: dummy1.pid,
        }),
        seedTunnel({
          id: "vt-persisted-stopping",
          status: "stopping",
          pid: dummy2.pid,
        }),
      ]),
    });

    await provider.stopAll();
    await Promise.all([dummy1.exited, dummy2.exited]);
    expect(isProcessAlive(dummy1.pid)).toBe(false);
    expect(isProcessAlive(dummy2.pid)).toBe(false);

    expect((await provider.getStatus("vt-persisted-active"))?.status).toBe(
      "stopped",
    );
    expect((await provider.getStatus("vt-persisted-stopping"))?.status).toBe(
      "stopped",
    );
  });

  it("automatically triggers expiry stop when background sweep runs", async () => {
    const dummy = spawnDummy();
    const { provider } = makeProvider(
      {
        [`${STORAGE_NS}:${KEY_TUNNELS}`]: JSON.stringify([
          seedTunnel({
            id: "vt-auto-expire",
            pid: dummy.pid,
            expiresAt: new Date(Date.now() - 1000).toISOString(),
          }),
        ]),
      },
      { expirySweepIntervalMs: 25 },
    );

    provider.startExpirySweep();
    try {
      await Promise.race([
        dummy.exited,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("Timed out waiting for expiry sweep kill")),
            3000,
          ),
        ),
      ]);
      expect(isProcessAlive(dummy.pid)).toBe(false);
    } finally {
      provider.detachAll();
    }
  });
});
