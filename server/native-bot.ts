import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { execCommand, type PluginHandlerContext } from "@getpaseo/plugin/server";
import { createHostClient } from "@getpaseo/client/node";
import { profileLabel, verifyAllowlist } from "./allowlist.ts";
import { botDataPath, paseoHome } from "./bot-data.ts";
import { findBotChat, startExistingOrMissing, type Rpc } from "./chat.ts";
import { withExistingGateway } from "./gateway.ts";
import { BOT_PROVIDER_ID } from "./provider.ts";

type Paseo = PluginHandlerContext["paseo"];
type GatewayRunner = <T>(
  profile: string,
  run: (rpc: Rpc) => Promise<T>,
  signal?: AbortSignal,
) => Promise<T>;

export type OpenNativeBotResult =
  | { status: "ready"; agentId: string }
  | { status: "missing" }
  | { status: "unavailable" };

const BINDING_KEY = "paseo-hermes-bot-mode.binding";
const pending = new Map<string, Promise<unknown>>();

type HostClient = ReturnType<typeof createHostClient>;

async function localEndpoint(home: string) {
  const args = ["daemon", "status", "--home", home, "--json"];
  const { stdout } = await execCommand("paseo", args, { timeout: 8000 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" || process.platform !== "darwin") throw error;
    return execCommand("/Applications/Paseo.app/Contents/Resources/bin/paseo", args, { timeout: 8000 });
  });
  const status = JSON.parse(stdout) as { listen?: unknown };
  if (typeof status.listen !== "string") throw new Error("Paseo daemon endpoint unavailable");
  let connection = status.listen;
  if (/^(0\.0\.0\.0|localhost):\d+$/.test(connection)) connection = connection.replace(/^[^:]+/, "127.0.0.1");
  if (!/^(?:127\.0\.0\.1|\[::1\]):\d+$/.test(connection)) {
    throw new Error("Paseo daemon endpoint is not loopback");
  }
  return connection;
}

export function assertSameDaemon(expectedServerId: string, connectedServerId: string | undefined) {
  if (connectedServerId !== expectedServerId) {
    throw new Error("현재 Paseo 데몬의 신원을 확인할 수 없습니다.");
  }
}

async function withLocalDaemon<T>(
  home: string,
  expectedServerId: string,
  work: (client: HostClient) => Promise<T>,
): Promise<T> {
  const credential = (await readFile(join(home, "local-credential"), "utf8")).trim();
  if (!credential) throw new Error("현재 Paseo 데몬의 로컬 자격 증명을 확인할 수 없습니다.");
  const connection = await localEndpoint(home);
  const client = createHostClient(connection, {
    clientId: randomUUID(),
    clientType: "cli",
    appVersion: "0.19.1",
    connectTimeoutMs: 8000,
    reconnect: { enabled: false },
    localCredential: async () => credential,
  });
  try {
    await client.connect();
    assertSameDaemon(expectedServerId, client.getLastServerInfoMessage()?.serverId ?? undefined);
    return await work(client);
  } finally {
    await client.close().catch(() => undefined);
  }
}

function serialize<T>(profile: string, task: () => Promise<T>): Promise<T> {
  const prior = pending.get(profile) ?? Promise.resolve();
  const run = prior.catch(() => undefined).then(task);
  pending.set(profile, run);
  const cleanup = () => {
    if (pending.get(profile) === run) pending.delete(profile);
  };
  void run.then(cleanup, cleanup);
  return run;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function matchesBinding(
  snapshot: {
    provider?: unknown;
    metadata?: Record<string, unknown> | null;
    labels?: Record<string, unknown> | null;
    persistence?: unknown;
    archivedAt?: string | null;
  } | null,
  binding: string,
  profile: string,
  rootId: string,
) {
  if (
    snapshot?.provider !== BOT_PROVIDER_ID ||
    (snapshot.archivedAt !== null && snapshot.archivedAt !== undefined)
  ) {
    return false;
  }
  const hasBindingMarker =
    snapshot.metadata?.[BINDING_KEY] === binding || snapshot.labels?.[BINDING_KEY] === binding;
  const persistence = asRecord(snapshot.persistence);
  const pluginPersistence = asRecord(asRecord(persistence?.metadata)?.pluginProviderPersistence);
  const data = asRecord(pluginPersistence?.data);
  return (
    hasBindingMarker &&
    persistence?.provider === BOT_PROVIDER_ID &&
    pluginPersistence?.version === 1 &&
    data?.profile === profile &&
    data?.rootId === rootId
  );
}

async function findExistingBoundAgent(paseo: Paseo, binding: string, profile: string, rootId: string) {
  try {
    const matches: { agent: { id: string } }[] = [];
    let cursor: string | undefined;
    for (;;) {
      const listed = await paseo.agents.list({
        includeBackground: true,
        page: { limit: 100, ...(cursor ? { cursor } : {}) },
      });
      matches.push(
        ...listed.entries.filter((agent) =>
          matchesBinding(
            agent.agent as unknown as {
              provider?: unknown;
              metadata?: Record<string, unknown> | null;
              labels?: Record<string, unknown> | null;
              persistence?: unknown;
              archivedAt?: string | null;
            },
            binding,
            profile,
            rootId,
          ),
        ),
      );
      const next = listed.pageInfo?.nextCursor ?? null;
      if (!listed.pageInfo?.hasMore || !next || next === cursor) break;
      cursor = next;
    }
    if (matches.length === 0) return "absent" as const;
    if (matches.length > 1) return "mismatch" as const;
    return { status: "match" as const, agentId: matches[0].agent.id };
  } catch {
    return "error" as const;
  }
}

export type NativeBotImportInput = {
  profile: string;
  rootId: string;
  binding: string;
  cwd: string;
  canonicalCwd: string;
  workspaceId?: string;
};

export type ProviderSessionDiscoveryCandidate = {
  providerId?: unknown;
  title?: unknown;
  cwd?: unknown;
  lastPromptPreview?: unknown;
  providerHandleId: string;
};

export function selectImportableSession(
  entries: readonly ProviderSessionDiscoveryCandidate[],
  input: Pick<NativeBotImportInput, "profile" | "binding" | "cwd" | "canonicalCwd">,
) {
  return entries.find(
    (candidate) =>
      candidate.providerId === BOT_PROVIDER_ID &&
      candidate.title === profileLabel(input.profile) &&
      candidate.lastPromptPreview === input.binding &&
      (candidate.cwd === input.cwd || candidate.cwd === input.canonicalCwd),
  );
}

async function importNativeBot(paseo: Paseo, input: NativeBotImportInput): Promise<string> {
  const home = paseoHome();
  const { self } = await paseo.hosts.list();
  const imported = await withLocalDaemon(home, self.serverId, async (client) => {
    const discovered = await client.fetchRecentProviderSessions({
      providers: [BOT_PROVIDER_ID],
      query: input.profile,
      limit: 20,
    });
    const entry = selectImportableSession(discovered.entries, input);
    if (!entry) throw new Error("Hermes Bot Chat provider session was not discoverable");
    return await client.importAgent({
      providerId: BOT_PROVIDER_ID,
      providerHandleId: entry.providerHandleId,
      cwd: input.cwd,
      workspaceId: input.workspaceId,
      labels: { [BINDING_KEY]: input.binding },
    });
  });
  return imported.id;
}

export type NativeBotImporter = (input: NativeBotImportInput) => Promise<string>;

async function openNativeBotTask(
  paseo: Paseo,
  profile: string,
  start: boolean,
  withGateway: GatewayRunner,
  importer: NativeBotImporter,
): Promise<OpenNativeBotResult> {
  let chat: { rootId: string; sessionId: string } | null;
  try {
    chat = await withGateway(profile, (rpc) => findBotChat(rpc));
  } catch {
    return { status: "unavailable" };
  }

  if (!chat) {
    if (!start) return { status: "missing" };
    try {
      await withGateway(profile, (rpc) => startExistingOrMissing(rpc, randomUUID()));
      chat = await withGateway(profile, (rpc) => findBotChat(rpc));
    } catch {
      return { status: "unavailable" };
    }
    if (!chat) return { status: "unavailable" };
  }

  const binding = `${profile}:${chat.rootId}`;

  const existing = await findExistingBoundAgent(paseo, binding, profile, chat.rootId);
  if (typeof existing === "object" && existing.status === "match") {
    return { status: "ready", agentId: existing.agentId };
  }
  if (existing === "mismatch" || existing === "error") return { status: "unavailable" };

  const cwd = botDataPath(profile);
  try {
    await mkdir(cwd, { recursive: true, mode: 0o700 });
  } catch {
    return { status: "unavailable" };
  }

  try {
    const canonicalCwd = await realpath(cwd).catch(() => cwd);
    const listed = await paseo.workspaces.list({ includeBackground: true });
    const existingWorkspace = listed.entries.find(
      (workspace) =>
        !workspace.archivingAt &&
        (workspace.workspaceDirectory === cwd || workspace.workspaceDirectory === canonicalCwd),
    );
    const workspace = existingWorkspace
      ? paseo.workspaces.ref(existingWorkspace.id)
      : await paseo.workspaces.create({
          source: { kind: "directory", path: cwd },
          title: "Hermes Bots",
          background: true,
        });

    const agentId = await importer({
      profile,
      rootId: chat.rootId,
      binding,
      cwd,
      canonicalCwd,
      workspaceId: workspace.id,
    });
    const agent = paseo.agents.ref(agentId);
    try {
      await agent.setMetadata({ [BINDING_KEY]: binding });
    } catch {
      // importAgent의 label과 실제 persistence가 정확하면 metadata 보조 기록 실패만으로 열기를 막지 않습니다.
    }
    const refreshed = await agent.refresh().catch(() => null);
    if (
      matchesBinding(
        refreshed?.agent as unknown as {
          provider?: unknown;
          metadata?: Record<string, unknown> | null;
          labels?: Record<string, unknown> | null;
          persistence?: unknown;
          archivedAt?: string | null;
        } | null,
        binding,
        profile,
        chat.rootId,
      )
    ) {
      return { status: "ready", agentId };
    }
    return { status: "unavailable" };
  } catch {
    const recheck = await findExistingBoundAgent(paseo, binding, profile, chat.rootId);
    if (typeof recheck === "object" && recheck.status === "match") {
      return { status: "ready", agentId: recheck.agentId };
    }
    return { status: "unavailable" };
  }
}

export function openNativeBot(
  paseo: Paseo,
  profile: string,
  start: boolean,
  withGateway: GatewayRunner = withExistingGateway,
  importer: NativeBotImporter = (input) => importNativeBot(paseo, input),
): Promise<OpenNativeBotResult> {
  verifyAllowlist(profile);
  return serialize(profile, () => openNativeBotTask(paseo, profile, start, withGateway, importer));
}
