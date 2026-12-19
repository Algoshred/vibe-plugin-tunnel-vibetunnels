/**
 * VibeTunnelsProvider — implements the TunnelProvider interface against
 * a shared `frps` server. Spawns `frpc` subprocesses locally.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { Subprocess } from "bun";

import {
  BoundLogger,
  gracefulKill as sdkGracefulKill,
  isProcessAlive as sdkIsProcessAlive,
} from "@vibecontrols/plugin-sdk";
import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

import { buildFrpcConfig, extractFrpsHint } from "./frpc-config.js";
import { resolveFrpcBinary, verifyFrpc } from "./frpc-binary.js";
import {
  KEY_TUNNELS,
  KEY_SESSIONS_PREFIX,
  KILL_GRACE_MS,
  PROVIDER_NAME,
  START_TIMEOUT_MS,
  STORAGE_NS,
  type AgentStorageProvider,
  type IssueSessionRequest,
  type TunnelInfo,
  type TunnelProvider,
  type TunnelProviderCapabilities,
  type TunnelSessionInfo,
} from "./types.js";

function isProcessAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  return sdkIsProcessAlive(pid);
}

const KEY_TOKEN_PREFIX = "token:";
const SAFE_TUNNEL_ID_RE = /^[a-zA-Z0-9._-]+$/;
const KILL_CONFIRM_MS = 500;
const KILL_CONFIRM_POLL_MS = 25;
const DEFAULT_EXPIRY_SWEEP_INTERVAL_MS = 30_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Resolve an optional session expiry timestamp from either an explicit
 * `expiresAt` ISO string (preferred — matches the control plane's exact clock)
 * or a positive `ttlSeconds` duration. Throws if `expiresAt` is malformed so
 * a broken expiry policy is never silently ignored (BOFF-25831).
 */
export function resolveSessionExpiry(
  req: Pick<IssueSessionRequest, "expiresAt" | "ttlSeconds">,
  nowMs: number = Date.now(),
): string | undefined {
  if (typeof req.expiresAt === "string" && req.expiresAt.trim().length > 0) {
    const parsed = Date.parse(req.expiresAt);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid expiresAt timestamp: "${req.expiresAt}"`);
    }
    return new Date(parsed).toISOString();
  }
  if (
    typeof req.ttlSeconds === "number" &&
    Number.isFinite(req.ttlSeconds) &&
    req.ttlSeconds > 0
  ) {
    return new Date(nowMs + req.ttlSeconds * 1000).toISOString();
  }
  return undefined;
}

function resolveTunnelExpiresAt(info: TunnelInfo): string | undefined {
  if (typeof info.expiresAt === "string" && info.expiresAt.trim().length > 0) {
    return info.expiresAt;
  }
  const metaExpiry = info.metadata?.["expiresAt"];
  if (typeof metaExpiry === "string" && metaExpiry.trim().length > 0) {
    return metaExpiry;
  }
  return undefined;
}

export function isTunnelExpired(
  info: TunnelInfo,
  nowMs: number = Date.now(),
): boolean {
  const raw = resolveTunnelExpiresAt(info);
  if (!raw) return false;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed <= nowMs;
}

export interface VibeTunnelsProviderOptions {
  /** Injectable clock for deterministic expiry tests. */
  now?: () => number;
  /** Interval for the background expiry/stale sweep. */
  expirySweepIntervalMs?: number;
  /** Override SIGTERM→SIGKILL grace period (ms). */
  killGraceMs?: number;
  /** Injectable process liveness check (tests). */
  isAlive?: (pid: number) => boolean;
  /** Injectable graceful kill helper (tests). */
  killPid?: (pid: number, graceMs: number) => Promise<void>;
}

export interface ExpirySweepResult {
  stopped: string[];
  failed: string[];
  reapedStale: string[];
}

function configDir(): string {
  const dir = join(
    process.env["VIBECONTROLS_DIR"] ?? join(homedir(), ".boff", "vibecontrols"),
    "plugins",
    "tunnel-vibetunnels",
  );
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best-effort on platforms that ignore POSIX chmod bits.
  }
  return dir;
}

export function assertSafeTunnelId(tunnelId: string): string {
  if (
    !tunnelId ||
    tunnelId === "." ||
    tunnelId === ".." ||
    tunnelId.includes("..") ||
    !SAFE_TUNNEL_ID_RE.test(tunnelId)
  ) {
    throw new Error(`Invalid tunnelId for config file path: "${tunnelId}"`);
  }
  return tunnelId;
}

function isPathInsideConfigDir(
  candidatePath: string,
  baseDir: string,
): boolean {
  const resolvedBase = resolve(baseDir);
  const resolvedCandidate = resolve(candidatePath);
  return resolvedCandidate.startsWith(`${resolvedBase}${sep}`);
}

export function resolveSafeConfigPath(tunnelId: string): string {
  const safeId = assertSafeTunnelId(tunnelId);
  const baseDir = configDir();
  const candidate = resolve(baseDir, `${safeId}.toml`);
  if (!isPathInsideConfigDir(candidate, baseDir)) {
    throw new Error(
      `Refusing config path outside plugin directory: ${candidate}`,
    );
  }
  return candidate;
}

function safeUnlinkConfig(candidatePath?: string): void {
  if (!candidatePath) return;
  const baseDir = configDir();
  if (
    !candidatePath.endsWith(".toml") ||
    !isPathInsideConfigDir(candidatePath, baseDir)
  ) {
    return;
  }
  try {
    if (existsSync(candidatePath)) {
      unlinkSync(candidatePath);
    }
  } catch {
    // Ignore ENOENT or race during cleanup.
  }
}

function unlinkAllConfigFiles(): number {
  const baseDir = configDir();
  let removed = 0;
  try {
    for (const entry of readdirSync(baseDir)) {
      if (!entry.endsWith(".toml")) continue;
      const fullPath = resolve(baseDir, entry);
      if (isPathInsideConfigDir(fullPath, baseDir)) {
        try {
          unlinkSync(fullPath);
          removed += 1;
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  } catch {
    // Directory may not exist yet.
  }
  return removed;
}

async function waitForFrpcStart(proc: Subprocess): Promise<{
  success: boolean;
  output: string;
}> {
  let output = "";
  let settled = false;
  const decoder = new TextDecoder();

  return new Promise((resolve) => {
    const finish = (success: boolean, suffix = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      resolve({ success, output: `${output}${suffix}` });
    };

    const inspect = () => {
      if (/start proxy success/i.test(output)) {
        finish(true);
        return;
      }
      if (
        /login to server failed|authentication failed|start error|start proxy error/i.test(
          output,
        )
      ) {
        finish(false);
      }
    };

    const readStream = async (stream: ReadableStream<Uint8Array> | null) => {
      if (!stream) return;
      const reader = stream.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          output += decoder.decode(value, { stream: true });
          inspect();
        }
      } catch (err) {
        if (!settled) output += `\n${String(err)}`;
      } finally {
        reader.releaseLock();
      }
    };

    void readStream(proc.stdout as ReadableStream<Uint8Array> | null);
    void readStream(proc.stderr as ReadableStream<Uint8Array> | null);
    void proc.exited.then((code) => {
      finish(false, `\nfrpc exited with code ${code}`);
    });

    const timeoutId = setTimeout(() => {
      finish(
        false,
        `\nTimed out after ${START_TIMEOUT_MS}ms waiting for frpc start success`,
      );
    }, START_TIMEOUT_MS);
  });
}

export class VibeTunnelsProvider implements TunnelProvider {
  readonly name = PROVIDER_NAME;

  private readonly processes = new Map<string, Subprocess>();
  /** Tunnel IDs being stopped intentionally — their exits are not crashes. */
  private readonly intentionalStops = new Set<string>();
  /** Per-tunnel expiry timers enforcing `expiresAt` locally (BOFF-25831). */
  private readonly expiryTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private expirySweepTimer: ReturnType<typeof setInterval> | null = null;
  private sweeping = false;
  private readonly storage: AgentStorageProvider;
  private readonly log: BoundLogger;
  private readonly now: () => number;
  private readonly expirySweepIntervalMs: number;
  private readonly killGraceMs: number;
  private readonly isAlive: (pid: number) => boolean;
  private readonly killPid: (pid: number, graceMs: number) => Promise<void>;

  constructor(host: HostServices, options: VibeTunnelsProviderOptions = {}) {
    // The agent's runtime storage is structurally identical to
    // AgentStorageProvider (string get/set, void delete) — narrow via a
    // single cast at the boundary so we don't drag the agent's broader
    // typed StorageProvider surface through the plugin.
    this.storage = host.storage as unknown as AgentStorageProvider;
    this.log = new BoundLogger(host.logger, PROVIDER_NAME);
    this.now = options.now ?? (() => Date.now());
    this.expirySweepIntervalMs =
      options.expirySweepIntervalMs ?? DEFAULT_EXPIRY_SWEEP_INTERVAL_MS;
    this.killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
    this.isAlive = options.isAlive ?? ((pid) => isProcessAlive(pid));
    this.killPid = options.killPid ?? sdkGracefulKill;
  }

  /**
   * Return the agent's currently active control-plane tunnel URL, if any.
   *
   * vibetunnels (frp-based) handles SESSION tunnels, not the agent's own
   * HTTP tunnel — that's spawned by the agent's pre-config phase
   * (src/core/tunnel-bootstrap.ts in @vibecontrols/agent) using
   * cloudflared. The auto-report subsystem queries whichever tunnel
   * provider is registered first; if that's us, we surface the
   * bootstrap-cloudflared URL so the platform records it correctly.
   *
   * Multi-agent isolation: read AGENT_TUNNEL_URL_<profile> where profile
   * is this process's VIBECONTROLS_PROFILE (same handle that scopes
   * on-disk state). Two agents in the same process tree never see each
   * other's URL because each profile has its own env key. Bootstrap
   * writes the same key.
   *
   * The unsuffixed `AGENT_TUNNEL_URL` is honoured ONLY when an
   * operator pins it explicitly (external-tunnel mode); we never
   * fall back to it from the bootstrap path because that would let
   * stale env from one agent leak into another.
   */
  async getActiveTunnelUrl(): Promise<string | null> {
    // Per-profile key set by tunnel-bootstrap.
    const profile = process.env.VIBECONTROLS_PROFILE ?? "default";
    const profileSuffix = profile.replace(/[^A-Za-z0-9_]/g, "_");
    const suffixed = process.env[`AGENT_TUNNEL_URL_${profileSuffix}`];
    if (suffixed) return suffixed;
    // External-tunnel mode: operator pinned `AGENT_TUNNEL_URL=...`
    // before launching `vibe start`. The unsuffixed key is the
    // operator's intent — agent processes inheriting this from the
    // shell are explicitly opting into "external mode" together.
    const externalUrl = process.env.AGENT_TUNNEL_URL;
    if (externalUrl) return externalUrl;
    // No bootstrap URL and no operator pin; vibetunnels doesn't manage
    // the agent's primary HTTP tunnel itself, so return null and let
    // the caller fall back to other discovery (e.g. agent record on
    // the backend).
    return null;
  }

  // ── Capabilities + health ───────────────────────────────────────────

  getCapabilities(): TunnelProviderCapabilities {
    return {
      provider: PROVIDER_NAME,
      supportsHttp: true,
      supportsHttps: true,
      supportsTcp: true,
      supportsUdp: false,
      supportsCustomDomains: true,
      supportsManagedSubdomains: true,
      supportsSessionTokens: true,
      supportsLiveLogs: true,
      supportsUsageMetrics: false,
      supportsRotateCredentials: true,
      platforms: ["darwin", "linux", "win32"],
    };
  }

  async healthCheck(): Promise<{
    ok: boolean;
    message?: string;
    details?: Record<string, unknown>;
  }> {
    try {
      const frpcPath = await resolveFrpcBinary();
      const result = await verifyFrpc(frpcPath);
      if (!result.ok) {
        return { ok: false, message: result.message };
      }
      return { ok: true, details: { frpcPath, version: result.version } };
    } catch (err) {
      return { ok: false, message: String(err) };
    }
  }

  // ── Storage helpers ─────────────────────────────────────────────────

  private async loadTunnels(): Promise<TunnelInfo[]> {
    const raw = await this.storage.get(STORAGE_NS, KEY_TUNNELS);
    if (!raw) return [];
    try {
      return JSON.parse(raw) as TunnelInfo[];
    } catch {
      this.log.warn("Corrupt tunnel list — resetting");
      return [];
    }
  }

  private async saveTunnels(tunnels: TunnelInfo[]): Promise<void> {
    await this.storage.set(STORAGE_NS, KEY_TUNNELS, JSON.stringify(tunnels));
  }

  private async upsertTunnel(info: TunnelInfo): Promise<void> {
    const tunnels = await this.loadTunnels();
    const idx = tunnels.findIndex((t) => t.id === info.id);
    if (idx >= 0) tunnels[idx] = info;
    else tunnels.push(info);
    await this.saveTunnels(tunnels);
  }

  private async loadSessions(tunnelId: string): Promise<TunnelSessionInfo[]> {
    const raw = await this.storage.get(
      STORAGE_NS,
      KEY_SESSIONS_PREFIX + tunnelId,
    );
    if (!raw) return [];
    try {
      return JSON.parse(raw) as TunnelSessionInfo[];
    } catch {
      return [];
    }
  }

  private async saveSessions(
    tunnelId: string,
    sessions: TunnelSessionInfo[],
  ): Promise<void> {
    await this.storage.set(
      STORAGE_NS,
      KEY_SESSIONS_PREFIX + tunnelId,
      JSON.stringify(sessions),
    );
  }

  // ── Interface impl ──────────────────────────────────────────────────

  async issueSession(req: IssueSessionRequest): Promise<TunnelSessionInfo> {
    const hint = extractFrpsHint(req);
    // Key agent-side storage by the backend tunnel id when the control
    // plane provides one. Without this the agent mints a random UUID and
    // the backend's subsequent stop/start calls (which use the backend
    // id) silently miss, leaving frpc processes orphaned.
    const backendTunnelId =
      typeof req.metadata?.["backendTunnelId"] === "string"
        ? (req.metadata["backendTunnelId"] as string)
        : undefined;
    const tunnelId = assertSafeTunnelId(backendTunnelId ?? crypto.randomUUID());
    const sessionId = hint.sessionId ?? crypto.randomUUID();
    const localHost = req.localHost ?? "127.0.0.1";
    const configPath = resolveSafeConfigPath(tunnelId);

    // Combine the agent-side `customDomain` (passed via the issueSession
    // request body) with any control-plane custom domains the backend
    // attached. Deduplicate so a single user-owned hostname doesn't get
    // emitted twice.
    const customDomains: string[] = [];
    if (req.customDomain) customDomains.push(req.customDomain);
    for (const d of hint.customDomains ?? []) {
      if (!customDomains.includes(d)) customDomains.push(d);
    }

    const toml = buildFrpcConfig({
      serverAddr: hint.serverAddr,
      serverPort: hint.serverPort,
      token: hint.token,
      useEnvToken: true,
      proxyName: hint.proxyName,
      protocol: req.protocol,
      localHost,
      localPort: req.localPort,
      tlsEnable: hint.tlsEnable,
      tcpmuxRoutingKey: hint.tcpmuxRoutingKey,
      managedHostname: hint.managedHostname,
      // When the backend pre-computed a `subdomain` prefix (because the
      // managed hostname is under the shard's frps subDomainHost), the
      // generated TOML emits `subdomain = X` instead of including the
      // managed hostname under `customDomains` — frps rejects the latter.
      subdomain: hint.subdomain,
      customDomains,
    });

    writeFileSync(configPath, toml, { encoding: "utf-8", mode: 0o600 });
    try {
      chmodSync(configPath, 0o600);
    } catch {
      // Best-effort on platforms that ignore POSIX chmod bits.
    }

    try {
      // Persist the frps auth token exclusively in encrypted agent storage.
      await this.storage.set(
        STORAGE_NS,
        KEY_TOKEN_PREFIX + tunnelId,
        hint.token,
      );

      const nowMs = this.now();
      const expiresAt = resolveSessionExpiry(req, nowMs);

      const info: TunnelInfo = {
        id: tunnelId,
        providerName: PROVIDER_NAME,
        status: "starting",
        protocol: req.protocol,
        localPort: req.localPort,
        localHost,
        url: hint.managedHostname
          ? `${req.protocol === "tcp" ? "tcp" : req.protocol}://${hint.managedHostname}`
          : "",
        managedHostname: hint.managedHostname,
        customDomains,
        sessionId,
        shardId: hint.shardId,
        expiresAt,
        createdAt: new Date(nowMs).toISOString(),
        metadata: {
          configPath,
          proxyName: hint.proxyName,
        },
      };
      await this.upsertTunnel(info);

      const session: TunnelSessionInfo = {
        sessionId,
        tunnelId,
        provider: PROVIDER_NAME,
        managedHostname: hint.managedHostname,
        customDomains,
        expiresAt,
        credentials: {
          configPath,
          proxyName: hint.proxyName,
        },
      };
      const sessions = await this.loadSessions(tunnelId);
      sessions.push(session);
      await this.saveSessions(tunnelId, sessions);

      return session;
    } catch (err) {
      safeUnlinkConfig(configPath);
      await this.storage
        .delete(STORAGE_NS, KEY_TOKEN_PREFIX + tunnelId)
        .catch(() => undefined);
      throw err;
    }
  }

  async start(tunnelId: string): Promise<TunnelInfo> {
    const tunnels = await this.loadTunnels();
    const info = tunnels.find((t) => t.id === tunnelId);
    if (!info) {
      throw new Error(`Tunnel ${tunnelId} not found`);
    }

    const expiresAt = resolveTunnelExpiresAt(info);
    if (isTunnelExpired(info, this.now())) {
      this.intentionalStops.add(tunnelId);
      try {
        await this.stopInternal(tunnelId, { reason: "expired" });
      } finally {
        this.intentionalStops.delete(tunnelId);
      }
      throw new Error(`Tunnel ${tunnelId} expired at ${expiresAt}`);
    }

    if (this.processes.has(tunnelId)) {
      return info;
    }

    // Reap any stale frpc PID left over from a prior run before spawning a new one.
    if (info.pid && this.isAlive(info.pid)) {
      this.intentionalStops.add(tunnelId);
      try {
        const survivors = await this.verifyAndKillPids([info.pid]);
        if (survivors.length > 0) {
          throw new Error(
            `Cannot restart tunnel ${tunnelId}: prior process(es) still alive: ${survivors.join(", ")}`,
          );
        }
      } finally {
        this.intentionalStops.delete(tunnelId);
      }
    }

    const configPath = (info.metadata?.configPath ?? "") as string;
    if (!configPath) {
      throw new Error(
        `Tunnel ${tunnelId} has no configPath — re-issue session`,
      );
    }
    const frpcPath = await resolveFrpcBinary();
    const storedToken = await this.storage.get(
      STORAGE_NS,
      KEY_TOKEN_PREFIX + tunnelId,
    );

    this.log.info(`Spawning frpc for tunnel ${tunnelId}`);
    const frpcEnv: Record<string, string | undefined> = { ...process.env };
    if (storedToken) {
      frpcEnv["VIBE_FRPC_AUTH_TOKEN"] = storedToken;
    }
    const proc = Bun.spawn([frpcPath, "-c", configPath], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: frpcEnv as Record<string, string>,
    });
    this.processes.set(tunnelId, proc);

    const { success, output } = await waitForFrpcStart(proc);

    if (!success) {
      this.processes.delete(tunnelId);
      await this.verifyAndKillPids([proc.pid], proc);
      const errored: TunnelInfo = {
        ...info,
        status: "error",
        updatedAt: new Date(this.now()).toISOString(),
        metadata: { ...info.metadata, startError: output.slice(-500) },
      };
      await this.upsertTunnel(errored);
      throw new Error(`frpc failed to report success: ${output.slice(-200)}`);
    }

    void proc.exited.then(async (code) => {
      if (this.intentionalStops.has(tunnelId)) return;
      if (this.processes.get(tunnelId) !== proc) return;
      this.processes.delete(tunnelId);
      this.clearExpiryTimer(tunnelId);
      this.log.warn(`frpc for ${tunnelId} exited unexpectedly (code=${code})`);
      const current = await this.loadTunnels();
      const idx = current.findIndex((t) => t.id === tunnelId);
      if (idx >= 0) {
        current[idx] = {
          ...current[idx]!,
          status: "error",
          pid: undefined,
          updatedAt: new Date(this.now()).toISOString(),
        };
        await this.saveTunnels(current);
      }
    });

    const active: TunnelInfo = {
      ...info,
      status: "active",
      pid: proc.pid,
      expiresAt,
      updatedAt: new Date(this.now()).toISOString(),
      url: info.managedHostname
        ? `${info.protocol === "tcp" ? "tcp" : info.protocol}://${info.managedHostname}`
        : info.url,
    };
    await this.upsertTunnel(active);
    if (expiresAt) {
      this.scheduleExpiry(tunnelId, expiresAt);
    }
    return active;
  }

  async stop(tunnelId: string): Promise<void> {
    this.intentionalStops.add(tunnelId);
    try {
      await this.stopInternal(tunnelId);
    } finally {
      this.intentionalStops.delete(tunnelId);
    }
  }

  private async stopInternal(
    tunnelId: string,
    opts: { reason?: string } = {},
  ): Promise<void> {
    this.clearExpiryTimer(tunnelId);
    const tunnels = await this.loadTunnels();
    const idx = tunnels.findIndex((t) => t.id === tunnelId);
    const tunnel = idx >= 0 ? tunnels[idx]! : undefined;
    const previousPid = tunnel?.pid;

    if (tunnel) {
      tunnel.status = "stopping";
      tunnel.updatedAt = new Date(this.now()).toISOString();
      await this.saveTunnels(tunnels);
    }

    // Kill BOTH in-memory handle and persisted PID (fallback after restart /
    // detach) and confirm every process actually exited (BOFF-25831).
    const proc = this.processes.get(tunnelId);
    const survivors = await this.verifyAndKillPids(
      [proc?.pid, previousPid],
      proc,
    );

    if (survivors.length > 0) {
      if (!proc || !survivors.includes(proc.pid)) {
        this.processes.delete(tunnelId);
      }
      if (tunnel) {
        const current = await this.loadTunnels();
        const currentIdx = current.findIndex((t) => t.id === tunnelId);
        if (currentIdx >= 0) {
          current[currentIdx] = {
            ...current[currentIdx]!,
            status: "stopping",
            pid: survivors[0],
            updatedAt: new Date(this.now()).toISOString(),
            metadata: {
              ...current[currentIdx]!.metadata,
              stopError: `Process(es) still alive after kill attempt: ${survivors.join(", ")}`,
            },
          };
          await this.saveTunnels(current);
        }
      }
      const message = `Failed to stop tunnel ${tunnelId}: process(es) still alive: ${survivors.join(", ")}`;
      this.log.warn(message);
      throw new Error(message);
    }

    this.processes.delete(tunnelId);

    const refreshed = await this.loadTunnels();
    const refreshedIdx = refreshed.findIndex((t) => t.id === tunnelId);
    if (refreshedIdx >= 0) {
      const existing = refreshed[refreshedIdx]!;
      const nextMeta: Record<string, unknown> = { ...existing.metadata };
      delete nextMeta["stopError"];
      if (opts.reason === "expired") {
        nextMeta["expired"] = true;
        nextMeta["stopReason"] = "expired";
      } else if (opts.reason) {
        nextMeta["stopReason"] = opts.reason;
      }
      refreshed[refreshedIdx] = {
        ...existing,
        status: "stopped",
        pid: undefined,
        updatedAt: new Date(this.now()).toISOString(),
        metadata: nextMeta,
      };
      await this.saveTunnels(refreshed);
    }
  }

  async delete(tunnelId: string): Promise<void> {
    await this.stop(tunnelId);
    const tunnels = await this.loadTunnels();
    const existing = tunnels.find((t) => t.id === tunnelId);
    const metaConfigPath =
      typeof existing?.metadata?.["configPath"] === "string"
        ? (existing.metadata["configPath"] as string)
        : undefined;

    await this.saveTunnels(tunnels.filter((t) => t.id !== tunnelId));
    await this.storage.delete(STORAGE_NS, KEY_SESSIONS_PREFIX + tunnelId);
    await this.storage.delete(STORAGE_NS, KEY_TOKEN_PREFIX + tunnelId);

    safeUnlinkConfig(metaConfigPath);
    if (SAFE_TUNNEL_ID_RE.test(tunnelId) && !tunnelId.includes("..")) {
      safeUnlinkConfig(resolveSafeConfigPath(tunnelId));
    }
  }

  async rotate(tunnelId: string): Promise<TunnelSessionInfo> {
    const tunnels = await this.loadTunnels();
    const info = tunnels.find((t) => t.id === tunnelId);
    if (!info) throw new Error(`Tunnel ${tunnelId} not found`);

    // Stop first and purge old config/token artifacts before re-issue.
    await this.stop(tunnelId);
    const metaConfigPath =
      typeof info.metadata?.["configPath"] === "string"
        ? (info.metadata["configPath"] as string)
        : undefined;
    safeUnlinkConfig(metaConfigPath);
    if (SAFE_TUNNEL_ID_RE.test(tunnelId) && !tunnelId.includes("..")) {
      safeUnlinkConfig(resolveSafeConfigPath(tunnelId));
    }
    await this.storage.delete(STORAGE_NS, KEY_TOKEN_PREFIX + tunnelId);

    // Without a fresh controlPlanePayload from the backend we cannot
    // re-issue here. The caller (backend) is expected to mint a new
    // session and feed it back through issueSession.
    throw new Error(
      "rotate requires a new session from the backend — call issueSession with a refreshed controlPlanePayload instead",
    );
  }

  async getStatus(tunnelId: string): Promise<TunnelInfo | null> {
    const tunnels = await this.loadTunnels();
    const tunnel = tunnels.find((t) => t.id === tunnelId) ?? null;
    if (!tunnel) return null;

    if (
      (tunnel.status === "active" ||
        tunnel.status === "starting" ||
        tunnel.status === "stopping") &&
      isTunnelExpired(tunnel, this.now())
    ) {
      await this.stopExpiredTunnel(tunnelId);
      const refreshed = await this.loadTunnels();
      return refreshed.find((t) => t.id === tunnelId) ?? null;
    }

    if (tunnel.status === "active" || tunnel.status === "stopping") {
      const proc = this.processes.get(tunnelId);
      const procAlive = proc ? this.isAlive(proc.pid) : false;
      const pidAlive =
        typeof tunnel.pid === "number" && tunnel.pid > 0
          ? this.isAlive(tunnel.pid)
          : false;
      const shouldReap =
        (tunnel.status === "active" && Boolean(tunnel.pid) && !pidAlive) ||
        (tunnel.status === "stopping" && !procAlive && !pidAlive);
      if (shouldReap) {
        tunnel.status = "stopped";
        tunnel.pid = undefined;
        tunnel.updatedAt = new Date(this.now()).toISOString();
        await this.upsertTunnel(tunnel);
        this.processes.delete(tunnelId);
        this.clearExpiryTimer(tunnelId);
      }
    }

    return tunnel;
  }

  async list(): Promise<TunnelInfo[]> {
    return this.loadTunnels();
  }

  async attachCustomDomain(tunnelId: string, domain: string): Promise<void> {
    const tunnels = await this.loadTunnels();
    const idx = tunnels.findIndex((t) => t.id === tunnelId);
    if (idx < 0) throw new Error(`Tunnel ${tunnelId} not found`);
    const current = tunnels[idx]!;
    const domains = current.customDomains ? [...current.customDomains] : [];
    if (!domains.includes(domain)) domains.push(domain);
    tunnels[idx] = {
      ...current,
      customDomains: domains,
      updatedAt: new Date().toISOString(),
    };
    await this.saveTunnels(tunnels);
    // frp OSS cannot reload config — caller must rotate() to apply.
    this.log.warn(`Attached ${domain} to ${tunnelId}; rotate tunnel to apply.`);
  }

  async detachCustomDomain(tunnelId: string, domain: string): Promise<void> {
    const tunnels = await this.loadTunnels();
    const idx = tunnels.findIndex((t) => t.id === tunnelId);
    if (idx < 0) throw new Error(`Tunnel ${tunnelId} not found`);
    const current = tunnels[idx]!;
    const domains = (current.customDomains ?? []).filter((d) => d !== domain);
    tunnels[idx] = {
      ...current,
      customDomains: domains,
      updatedAt: new Date().toISOString(),
    };
    await this.saveTunnels(tunnels);
  }

  async listSessions(tunnelId: string): Promise<TunnelSessionInfo[]> {
    return this.loadSessions(tunnelId);
  }

  // ── Expiry & housekeeping (BOFF-25831) ──────────────────────────────

  /** Start the background expiry/stale sweep timer. Idempotent. */
  startExpirySweep(): void {
    if (this.expirySweepTimer) return;
    this.expirySweepTimer = setInterval(() => {
      void this.enforceExpiredTunnels().catch(() => {
        /* next sweep retries */
      });
    }, this.expirySweepIntervalMs);
    this.expirySweepTimer.unref?.();
  }

  /** Stop the background expiry/stale sweep timer. Idempotent. */
  stopExpirySweep(): void {
    if (this.expirySweepTimer) {
      clearInterval(this.expirySweepTimer);
      this.expirySweepTimer = null;
    }
  }

  private clearExpiryTimer(tunnelId: string): void {
    const existing = this.expiryTimers.get(tunnelId);
    if (existing) {
      clearTimeout(existing);
      this.expiryTimers.delete(tunnelId);
    }
  }

  private clearAllExpiryTimers(): void {
    for (const timer of this.expiryTimers.values()) {
      clearTimeout(timer);
    }
    this.expiryTimers.clear();
  }

  private scheduleExpiry(tunnelId: string, expiresAt?: string): void {
    this.clearExpiryTimer(tunnelId);
    if (!expiresAt) return;
    const expiresMs = Date.parse(expiresAt);
    if (!Number.isFinite(expiresMs)) return;

    const remaining = expiresMs - this.now();
    if (remaining <= 0) {
      const timer = setTimeout(() => {
        this.expiryTimers.delete(tunnelId);
        void this.stopExpiredTunnel(tunnelId);
      }, 0);
      timer.unref?.();
      this.expiryTimers.set(tunnelId, timer);
      return;
    }

    const delay = Math.min(remaining, MAX_TIMEOUT_MS);
    const timer = setTimeout(() => {
      this.expiryTimers.delete(tunnelId);
      if (this.now() < expiresMs) {
        this.scheduleExpiry(tunnelId, expiresAt);
        return;
      }
      void this.stopExpiredTunnel(tunnelId);
    }, delay);
    timer.unref?.();
    this.expiryTimers.set(tunnelId, timer);
  }

  private async stopExpiredTunnel(tunnelId: string): Promise<void> {
    this.intentionalStops.add(tunnelId);
    try {
      await this.stopInternal(tunnelId, { reason: "expired" });
      this.log.info(`Tunnel ${tunnelId} stopped automatically at expiry`);
    } catch (err) {
      this.log.warn(
        `Expired tunnel ${tunnelId} failed to confirm stop — sweep will retry: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.intentionalStops.delete(tunnelId);
    }
  }

  private async verifyAndKillPids(
    candidatePids: Array<number | undefined>,
    proc?: Subprocess,
  ): Promise<number[]> {
    const pids = [
      ...new Set(
        candidatePids.filter(
          (pid): pid is number =>
            typeof pid === "number" && Number.isFinite(pid) && pid > 0,
        ),
      ),
    ];
    const survivors: number[] = [];

    for (const pid of pids) {
      if (!this.isAlive(pid)) continue;
      await this.killPid(pid, this.killGraceMs);

      if (proc && proc.pid === pid) {
        await Promise.race([
          proc.exited.catch(() => undefined),
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, KILL_CONFIRM_MS);
            t.unref?.();
          }),
        ]);
      }

      let waited = 0;
      while (this.isAlive(pid) && waited < KILL_CONFIRM_MS) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, KILL_CONFIRM_POLL_MS);
          t.unref?.();
        });
        waited += KILL_CONFIRM_POLL_MS;
      }

      if (this.isAlive(pid)) {
        survivors.push(pid);
      }
    }

    return survivors;
  }

  /**
   * Enforce expiry timestamps and reconcile stale/stopping tunnel records.
   * Safe to run on startup (after agent restart) and on a periodic interval.
   */
  async enforceExpiredTunnels(): Promise<ExpirySweepResult> {
    const result: ExpirySweepResult = {
      stopped: [],
      failed: [],
      reapedStale: [],
    };
    if (this.sweeping) return result;
    this.sweeping = true;
    try {
      const nowMs = this.now();
      const tunnels = await this.loadTunnels();

      for (const tunnel of tunnels) {
        const isLiveState =
          tunnel.status === "active" ||
          tunnel.status === "starting" ||
          tunnel.status === "stopping";
        if (!isLiveState) {
          this.clearExpiryTimer(tunnel.id);
          continue;
        }

        if (isTunnelExpired(tunnel, nowMs)) {
          this.intentionalStops.add(tunnel.id);
          try {
            await this.stopInternal(tunnel.id, { reason: "expired" });
            result.stopped.push(tunnel.id);
          } catch (err) {
            result.failed.push(tunnel.id);
            this.log.warn(
              `Expiry sweep could not confirm stop for ${tunnel.id}: ${err instanceof Error ? err.message : String(err)}`,
            );
          } finally {
            this.intentionalStops.delete(tunnel.id);
          }
          continue;
        }

        const proc = this.processes.get(tunnel.id);
        const procAlive = proc ? this.isAlive(proc.pid) : false;
        const pidAlive =
          typeof tunnel.pid === "number" && tunnel.pid > 0
            ? this.isAlive(tunnel.pid)
            : false;

        if (
          (tunnel.status === "active" || tunnel.status === "stopping") &&
          !procAlive &&
          !pidAlive
        ) {
          this.processes.delete(tunnel.id);
          this.clearExpiryTimer(tunnel.id);
          tunnel.status = "stopped";
          tunnel.pid = undefined;
          tunnel.updatedAt = new Date(nowMs).toISOString();
          await this.upsertTunnel(tunnel);
          result.reapedStale.push(tunnel.id);
          continue;
        }

        const expiresAt = resolveTunnelExpiresAt(tunnel);
        if (expiresAt && !this.expiryTimers.has(tunnel.id)) {
          this.scheduleExpiry(tunnel.id, expiresAt);
        }
      }

      return result;
    } catch (err) {
      this.log.warn(
        `Expiry sweep failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return result;
    } finally {
      this.sweeping = false;
    }
  }

  async resumeOrphanedTunnels(): Promise<void> {
    const result = await this.enforceExpiredTunnels();
    if (result.reapedStale.length > 0) {
      this.log.info(
        `Marked ${result.reapedStale.length} orphaned tunnel(s) as stopped`,
      );
    }
    if (result.stopped.length > 0) {
      this.log.info(
        `Stopped ${result.stopped.length} expired tunnel(s) on startup`,
      );
    }
    if (result.failed.length > 0) {
      this.log.warn(
        `Failed to stop ${result.failed.length} expired tunnel(s) on startup — sweep will retry`,
      );
    }
    this.startExpirySweep();
  }

  async stopAll(): Promise<void> {
    this.stopExpirySweep();
    this.clearAllExpiryTimers();

    const tunnels = await this.loadTunnels();
    const ids = new Set<string>(this.processes.keys());
    for (const t of tunnels) {
      if (
        t.status === "active" ||
        t.status === "starting" ||
        t.status === "stopping" ||
        (typeof t.pid === "number" && t.pid > 0 && this.isAlive(t.pid))
      ) {
        ids.add(t.id);
      }
    }

    for (const id of ids) {
      try {
        await this.stop(id);
        this.log.info(`Stopped tunnel ${id} on shutdown`);
      } catch (err) {
        this.log.warn(
          `Failed to confirm stop for tunnel ${id} on shutdown: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /**
   * Full nuke teardown: force-reap every frpc subprocess this provider
   * spawned AND wipe its persisted storage namespace. Unlike `stopAll`
   * (which only kills processes — leaving the tunnel/session records on
   * disk for the next start) and unlike `detachAll` (which preserves the
   * subprocesses for hot reload), `nukeAll` leaves NOTHING behind. The
   * agent calls this via the plugin's `onNuke` hook while the daemon is
   * still up, so `this.processes` is fully populated.
   */
  async nukeAll(): Promise<void> {
    // Reuse the shutdown teardown to kill every tracked frpc subprocess.
    await this.stopAll();

    // Wipe every key under this provider's storage namespace (the tunnel
    // list + per-tunnel session records). The agent storage surface has
    // no namespace-wide delete, so enumerate then delete each key.
    const keys = await this.storage.list(STORAGE_NS);
    for (const key of keys) {
      await this.storage.delete(STORAGE_NS, key);
    }
    const removedConfigs = unlinkAllConfigFiles();
    this.log.info(
      `Nuked ${keys.length} storage key(s) under "${STORAGE_NS}" and unlinked ${removedConfigs} config file(s)`,
    );
  }

  detachAll(): void {
    // Hot-reload: leave subprocesses running, just clear in-memory refs + timers.
    this.stopExpirySweep();
    this.clearAllExpiryTimers();
    this.processes.clear();
  }
}
