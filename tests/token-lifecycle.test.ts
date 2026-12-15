import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

import { assertSafeTunnelId, VibeTunnelsProvider } from "../src/provider.js";
import { STORAGE_NS } from "../src/types.js";

function makeProvider(opts?: { failOnSetKey?: string }) {
  const store = new Map<string, string>();
  const storage = {
    get: async (ns: string, key: string) => store.get(`${ns}:${key}`) ?? null,
    set: async (ns: string, key: string, value: string) => {
      if (opts?.failOnSetKey && key === opts.failOnSetKey) {
        throw new Error("Simulated storage write failure");
      }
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
  return { provider: new VibeTunnelsProvider(hostServices), store };
}

describe("BOFF-17643: VibeTunnels token confidentiality, permissions, and config lifecycle", () => {
  const origDir = process.env["VIBECONTROLS_DIR"];
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "vibe-vt-test-"));
    process.env["VIBECONTROLS_DIR"] = tempRoot;
  });

  afterEach(() => {
    if (origDir === undefined) delete process.env["VIBECONTROLS_DIR"];
    else process.env["VIBECONTROLS_DIR"] = origDir;
    rmSync(tempRoot, { recursive: true, force: true });
  });

  const synthToken = ["synth", "frps", "auth", "token", "987654321"].join("-");

  function samplePayload(tunnelId: string) {
    return {
      protocol: "http" as const,
      localPort: 3005,
      metadata: {
        backendTunnelId: tunnelId,
      },
      controlPlanePayload: {
        serverAddr: "shard1.vibetunnels.com",
        serverPort: 7000,
        token: synthToken,
        proxyName: `proxy-${tunnelId}`,
        managedHostname: `${tunnelId}.vibetunnels.com`,
        tlsEnable: true,
      },
    };
  }

  it("keeps auth token out of TOML file, sets 0o700/0o600 permissions, and stores token in encrypted storage", async () => {
    const { provider, store } = makeProvider();
    const session = await provider.issueSession(samplePayload("tun-sec-1"));
    const configPath = session.credentials?.["configPath"] as string;
    expect(existsSync(configPath)).toBe(true);

    // Raw auth token MUST NOT appear in plaintext TOML file on disk.
    const content = readFileSync(configPath, "utf-8");
    expect(content).not.toContain(synthToken);
    expect(content).toContain('token = "{{ .Envs.VIBE_FRPC_AUTH_TOKEN }}"');

    // Token IS stored in encrypted agent storage.
    expect(store.get(`${STORAGE_NS}:token:tun-sec-1`)).toBe(synthToken);

    // Explicit owner-only permissions on directory (0o700) and file (0o600).
    if (process.platform !== "win32") {
      expect(statSync(dirname(configPath)).mode & 0o777).toBe(0o700);
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    }
  });

  it("unlinks config file and removes token + session keys on delete", async () => {
    const { provider, store } = makeProvider();
    const session = await provider.issueSession(samplePayload("tun-del-1"));
    const configPath = session.credentials?.["configPath"] as string;
    expect(existsSync(configPath)).toBe(true);

    await provider.delete("tun-del-1");

    expect(existsSync(configPath)).toBe(false);
    expect(store.has(`${STORAGE_NS}:token:tun-del-1`)).toBe(false);
    expect(store.has(`${STORAGE_NS}:sessions:tun-del-1`)).toBe(false);
    // Repeated delete is idempotent.
    await expect(provider.delete("tun-del-1")).resolves.toBeUndefined();
  });

  it("unlinks config file and clears token key on failed issueSession", async () => {
    const { provider, store } = makeProvider({
      failOnSetKey: "sessions:tun-fail-1",
    });
    await expect(
      provider.issueSession(samplePayload("tun-fail-1")),
    ).rejects.toThrow(/Simulated storage write failure/);

    const expectedPath = join(
      tempRoot,
      "plugins",
      "tunnel-vibetunnels",
      "tun-fail-1.toml",
    );
    expect(existsSync(expectedPath)).toBe(false);
    expect(store.has(`${STORAGE_NS}:token:tun-fail-1`)).toBe(false);
  });

  it("unlinks config file and clears token key on rotate", async () => {
    const { provider, store } = makeProvider();
    const session = await provider.issueSession(samplePayload("tun-rot-1"));
    const configPath = session.credentials?.["configPath"] as string;
    expect(existsSync(configPath)).toBe(true);

    await expect(provider.rotate("tun-rot-1")).rejects.toThrow(
      /rotate requires/,
    );
    expect(existsSync(configPath)).toBe(false);
    expect(store.has(`${STORAGE_NS}:token:tun-rot-1`)).toBe(false);
  });

  it("unlinks all config files and wipes all storage keys on nukeAll", async () => {
    const { provider, store } = makeProvider();
    const s1 = await provider.issueSession(samplePayload("tun-nuke-1"));
    const s2 = await provider.issueSession(samplePayload("tun-nuke-2"));
    const p1 = s1.credentials?.["configPath"] as string;
    const p2 = s2.credentials?.["configPath"] as string;
    expect(existsSync(p1)).toBe(true);
    expect(existsSync(p2)).toBe(true);

    await provider.nukeAll();

    expect(existsSync(p1)).toBe(false);
    expect(existsSync(p2)).toBe(false);
    expect(store.size).toBe(0);
  });

  it("rejects path-traversal tunnel IDs", () => {
    for (const bad of ["../escape", "a/b", "a\\b", "..", ".", ""]) {
      expect(() => assertSafeTunnelId(bad)).toThrow(/Invalid tunnelId/);
    }
  });
});
