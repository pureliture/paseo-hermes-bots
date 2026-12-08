import { createHash } from "node:crypto";
import {
  negotiateProviderCapabilities,
  requireProviderCapabilities,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderPersistence,
  type ProviderRegistration,
  type ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import { configuredBotProfiles, isProfileName, profileLabel, verifyAllowlist } from "./allowlist.ts";
import { botDataPath, paseoHome } from "./bot-data.ts";
import {
  findBotChat,
  readBotReceipt,
  readPage,
  submitExistingBot,
  type Rpc,
} from "./chat.ts";
import { withExistingGateway } from "./gateway.ts";
import type { Admission } from "../shared/bot";

export const BOT_PROVIDER_ID = "hermes-bot-chat";

const CAPABILITIES = ["prompt.message", "session.persistence", "session.list"] as const;
const MAX_PAGES_PER_CYCLE = 5;
const PAGE_SIZE = 100;
const WATCH_INTERVAL_MS = 1800;
const WATCH_RETRY_MS = 3000;
const POLL_INTERVAL_MS = 1000;
const POLL_TIMEOUT_MS = 180_000;
const MAX_PROMPT_LENGTH = 8000;

type AbortSignalStatic = typeof AbortSignal & {
  any(signals: readonly AbortSignal[]): AbortSignal;
  timeout(ms: number): AbortSignal;
};
const abortSignal = AbortSignal as AbortSignalStatic;

const GATEWAY_NOTICE_ID = "hermes-bot-gateway";
const BROKEN_NOTICE_ID = "hermes-bot-chat-missing";
const ROW_IDENTITY_NOTICE_ID = "hermes-bot-row-identity";

type WithGateway = <T>(
  profile: string,
  run: (rpc: Rpc) => Promise<T>,
  signal?: AbortSignal,
) => Promise<T>;

export type BotProviderTimers = {
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  watchIntervalMs?: number;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isLocalId(value: unknown): value is string {
  return typeof value === "string" && /^local-[A-Za-z0-9_-]+$/.test(value);
}

function abortError() {
  const error = new Error("작업이 취소되었습니다.");
  error.name = "AbortError";
  return error;
}

function isAbort(error: unknown) {
  return error instanceof Error && error.name === "AbortError";
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      (timer as { unref: () => void }).unref();
    }
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface BotSessionState {
  sessionId: string;
  profile: string;
  rootId: string;
  tipId: string;
  cursor: string | null;
  seenIds: Set<string>;
  userRowClientMessageIds: Map<number, string>;
  promptActive: boolean;
  broken: boolean;
  noticeActive: boolean;
  rowIdentityNoticeActive: boolean;
  abort: AbortController;
  syncChain: Promise<unknown>;
  persistence: ProviderPersistence;
  config: ProviderSessionConfig;
}

interface ConnectionState {
  sessions: Map<string, BotSessionState>;
  opening: Map<string, AbortController>;
  submittedClientMessageIds: Map<string, Set<string>>;
  emit(event: ProviderEvent): void;
  capabilities: readonly string[];
  withGateway: WithGateway;
  timers: Required<Omit<BotProviderTimers, "sleep">> & {
    sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  };
  closed(): boolean;
}

export function createHermesBotProvider(): ProviderRegistration {
  return {
    id: BOT_PROVIDER_ID,
    label: "Hermes Bot Chat",
    description: "허용된 Hermes 프로필의 기존 Bot Chat을 네이티브 Agent로 연결합니다.",
    async connect(request) {
      if (!request.versions.includes(1)) {
        throw new Error("Provider protocol version 1 is required");
      }
      return createBotConnection(negotiateProviderCapabilities(request.capabilities, CAPABILITIES));
    },
  };
}

export function createBotConnection(
  capabilities: readonly string[],
  withGateway: WithGateway = withExistingGateway,
  timers: BotProviderTimers = {},
): ProviderConnection {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, BotSessionState>();
  const opening = new Map<string, AbortController>();
  const submittedClientMessageIds = new Map<string, Set<string>>();
  let closed = false;
  const resolvedTimers: ConnectionState["timers"] = {
    sleep: timers.sleep ?? sleep,
    pollIntervalMs: timers.pollIntervalMs ?? POLL_INTERVAL_MS,
    pollTimeoutMs: timers.pollTimeoutMs ?? POLL_TIMEOUT_MS,
    watchIntervalMs: timers.watchIntervalMs ?? WATCH_INTERVAL_MS,
  };
  const emit = (event: ProviderEvent) => {
    if (closed) return;
    for (const listener of listeners) listener(event);
  };
  const state: ConnectionState = {
    sessions,
    opening,
    submittedClientMessageIds,
    emit,
    capabilities,
    withGateway,
    timers: resolvedTimers,
    closed: () => closed,
  };

  return {
    version: 1,
    capabilities,
    async send(input) {
      if (closed) throw new Error("Provider connection is closed");
      queueMicrotask(() => {
        if (closed) return;
        void dispatch(input, state).catch((error) => reportInputError(input, state, error));
      });
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const controller of opening.values()) controller.abort();
      for (const session of sessions.values()) session.abort.abort();
      opening.clear();
      sessions.clear();
      listeners.clear();
    },
  };
}

function reportInputError(input: ProviderInput, state: ConnectionState, error: unknown) {
  if (isAbort(error) || state.closed()) return;
  const message = "요청을 처리할 수 없습니다.";
  if (input.type === "session.prompt") {
    state.emit({
      type: "session.prompt_result",
      sessionId: input.sessionId,
      clientMessageId: input.prompt.clientMessageId,
      result: { type: "failed", error: { message } },
    });
    return;
  }
  if ("requestId" in input) {
    state.emit({
      type: "request.failed",
      requestId: input.requestId,
      error: { message },
    });
  }
}

function validateAdmission(input: ProviderInput, state: ConnectionState): void {
  if (input.type === "session.open") {
    if (state.sessions.has(input.sessionId) || state.opening.has(input.sessionId)) {
      throw new Error(`Session already exists: ${input.sessionId}`);
    }
    requireProviderCapabilities(state.capabilities, input);
    return;
  }
  if (!("sessionId" in input)) {
    requireProviderCapabilities(state.capabilities, input);
    return;
  }
  if (!state.sessions.has(input.sessionId) && !state.opening.has(input.sessionId)) {
    throw new Error(`Unknown session: ${input.sessionId}`);
  }
  requireProviderCapabilities(state.capabilities, input);
}

async function dispatch(input: ProviderInput, state: ConnectionState): Promise<void> {
  validateAdmission(input, state);
  switch (input.type) {
    case "catalog":
      state.emit({
        type: "catalog",
        requestId: input.requestId,
        catalog: {
          models: configuredBotProfiles().map((profile) => ({
            id: profile,
            label: profileLabel(profile),
          })),
          modes: [],
        },
      });
      return;
    case "sessions":
      await listImportableSessions(input, state);
      return;
    case "session.open":
      await openSession(input, state);
      return;
    case "session.prompt":
      await promptSession(input, state);
      return;
    case "session.interrupt":
      state.emit({
        type: "request.failed",
        requestId: input.requestId,
        error: { message: "공유 Hermes Bot Chat은 여기서 중단할 수 없습니다." },
      });
      return;
    case "session.close":
      closeSession(input.sessionId, state);
      state.emit({ type: "session.closed", sessionId: input.sessionId });
      state.emit({ type: "request.completed", requestId: input.requestId });
      return;
    default:
      if ("requestId" in input) {
        state.emit({
          type: "request.failed",
          requestId: input.requestId,
          error: { message: "이 Provider가 지원하지 않는 요청입니다." },
        });
      }
  }
}


async function listImportableSessions(
  input: Extract<ProviderInput, { type: "sessions" }>,
  state: ConnectionState,
): Promise<void> {
  const sessions: Array<{ persistence: ProviderPersistence; cwd: string; title: string; description: string }> = [];
  try {
    paseoHome();
  } catch {
    state.emit({ type: "sessions", requestId: input.requestId, sessions });
    return;
  }
  for (const profile of configuredBotProfiles()) {
    try {
      const chat = await state.withGateway(profile, (rpc) => findBotChat(rpc));
      if (!chat) continue;
      const title = profileLabel(profile);
      const haystack = `${profile} ${title} ${chat.rootId}`.toLowerCase();
      if (input.query && !haystack.includes(input.query.toLowerCase())) continue;
      sessions.push({
        persistence: { version: 1, data: { profile, rootId: chat.rootId } },
        cwd: botDataPath(profile),
        title,
        description: `${profile}:${chat.rootId}`,
      });
      if (input.limit !== undefined && sessions.length >= input.limit) break;
    } catch {
      // Discovery은 다른 허용 profile을 계속 나열하고, 열기 시점에 다시 fail-closed로 검증합니다.
    }
  }
  state.emit({ type: "sessions", requestId: input.requestId, sessions });
}

function closeSession(sessionId: string, state: ConnectionState) {
  const session = state.sessions.get(sessionId);
  if (session) {
    session.abort.abort();
    state.sessions.delete(sessionId);
  }
  const pending = state.opening.get(sessionId);
  if (pending) {
    pending.abort();
    state.opening.delete(sessionId);
  }
}

function serializeSync<T>(session: BotSessionState, task: () => Promise<T>): Promise<T> {
  const run = session.syncChain.catch(() => undefined).then(task);
  session.syncChain = run.catch(() => undefined);
  return run;
}

function publishRow(
  session: BotSessionState,
  state: ConnectionState,
  row: { id: number; role: "user" | "assistant"; text: string },
) {
  const itemId = `hermes:${session.rootId}:${row.id}`;
  if (session.seenIds.has(itemId)) return;
  session.seenIds.add(itemId);
  const clientMessageId =
    row.role === "user" ? session.userRowClientMessageIds.get(row.id) : undefined;
  state.emit({
    type: "timeline.item",
    sessionId: session.sessionId,
    item:
      row.role === "user"
        ? {
            type: "user_message",
            id: itemId,
            text: row.text,
            ...(clientMessageId ? { clientMessageId } : {}),
          }
        : { type: "assistant_message", id: itemId, text: row.text },
  });
}

async function scanTranscript(
  session: BotSessionState,
  state: ConnectionState,
  rpc: Rpc,
  onRow: (row: { id: number; role: "user" | "assistant"; text: string }) => void,
): Promise<"ok" | "broken"> {
  const chat = await findBotChat(rpc);
  if (!chat || chat.rootId !== session.rootId) return "broken";
  if (chat.sessionId !== session.tipId) {
    session.tipId = chat.sessionId;
    session.cursor = null;
  }
  for (let page = 0; page < MAX_PAGES_PER_CYCLE; page += 1) {
    const result = await readPage(rpc, session.tipId, session.cursor ?? undefined, PAGE_SIZE, "oldest");
    for (const row of result.messages) onRow(row);
    const next = result.nextCursor;
    if (!next || next === session.cursor) {
      session.cursor = next;
      return "ok";
    }
    session.cursor = next;
  }
  return "ok";
}

function syncTranscript(
  session: BotSessionState,
  state: ConnectionState,
  rpc: Rpc,
): Promise<"ok" | "broken"> {
  return scanTranscript(session, state, rpc, (row) => publishRow(session, state, row));
}

function markBroken(session: BotSessionState, state: ConnectionState) {
  if (session.broken) return;
  session.broken = true;
  state.emit({
    type: "session.notice",
    sessionId: session.sessionId,
    notice: {
      id: BROKEN_NOTICE_ID,
      severity: "error",
      title: "기존 Hermes Bot Chat을 확인할 수 없습니다.",
      description: "대화가 삭제되거나 바뀌었습니다. 새 대화를 자동으로 만들지 않습니다.",
    },
  });
}

function reportGatewayNotice(session: BotSessionState, state: ConnectionState) {
  if (session.noticeActive || session.broken) return;
  session.noticeActive = true;
  state.emit({
    type: "session.notice",
    sessionId: session.sessionId,
    notice: {
      id: GATEWAY_NOTICE_ID,
      severity: "warning",
      title: "Hermes Gateway에 연결할 수 없습니다.",
      description: "연결이 복구되면 기록을 자동으로 다시 읽습니다.",
    },
  });
}

function dismissGatewayNotice(session: BotSessionState, state: ConnectionState) {
  if (!session.noticeActive) return;
  session.noticeActive = false;
  state.emit({
    type: "session.notice",
    sessionId: session.sessionId,
    notice: {
      id: GATEWAY_NOTICE_ID,
      severity: "warning",
      title: "Hermes Gateway에 연결할 수 없습니다.",
      dismissed: true,
    },
  });
}

function reportMissingRowIdentity(session: BotSessionState, state: ConnectionState) {
  if (session.rowIdentityNoticeActive) return;
  session.rowIdentityNoticeActive = true;
  state.emit({
    type: "session.notice",
    sessionId: session.sessionId,
    notice: {
      id: ROW_IDENTITY_NOTICE_ID,
      severity: "warning",
      title: "Hermes가 메시지 행 주소를 반환하지 않았습니다.",
      description: "추정으로 연결하지 않았습니다. 이 메시지는 낙관적 표시와 병합되지 않을 수 있습니다.",
    },
  });
}

function sessionIsLive(session: BotSessionState, state: ConnectionState) {
  return state.sessions.get(session.sessionId) === session && !session.abort.signal.aborted;
}

async function watchSession(session: BotSessionState, state: ConnectionState): Promise<void> {
  const { signal } = session.abort;
  while (!signal.aborted && !session.broken && sessionIsLive(session, state)) {
    try {
      await state.withGateway(
        session.profile,
        async (rpc) => {
          while (!signal.aborted && !session.broken && sessionIsLive(session, state)) {
            await state.timers.sleep(state.timers.watchIntervalMs, signal);
            if (signal.aborted || session.promptActive || session.broken) continue;
            const outcome = await serializeSync(session, () => {
              if (signal.aborted || session.promptActive || session.broken) {
                return Promise.resolve("ok" as const);
              }
              return syncTranscript(session, state, rpc);
            });
            if (outcome === "broken") {
              markBroken(session, state);
              return;
            }
            dismissGatewayNotice(session, state);
          }
        },
        signal,
      );
    } catch (error) {
      if (signal.aborted || isAbort(error)) break;
      if (!sessionIsLive(session, state)) break;
      reportGatewayNotice(session, state);
      try {
        await state.timers.sleep(WATCH_RETRY_MS, signal);
      } catch {
        break;
      }
    }
  }
}

type OpenBinding = { profile: string; rootId: string } | { error: string };

function readOpenBinding(input: Extract<ProviderInput, { type: "session.open" }>): OpenBinding {
  const persisted = asRecord(input.persistence?.data);
  if (input.persistence && (input.persistence.version !== 1 || !persisted)) {
    return { error: "저장된 Hermes Bot Chat 정보를 확인할 수 없습니다." } as const;
  }
  const persistedProfile = typeof persisted?.profile === "string" ? persisted.profile : undefined;
  const persistedRoot = typeof persisted?.rootId === "string" ? persisted.rootId : undefined;
  if (input.persistence && (!persistedProfile || !persistedRoot)) {
    return { error: "저장된 Hermes Bot Chat 정보를 확인할 수 없습니다." } as const;
  }
  const configModel = input.config.model;
  const configRoot = input.config.providerOptions?.botRootId;
  if (persistedProfile && configModel && configModel !== persistedProfile) {
    return { error: "저장된 Hermes Bot Chat 정보가 현재 설정과 다릅니다." } as const;
  }
  if (persistedRoot && configRoot !== undefined && configRoot !== persistedRoot) {
    return { error: "저장된 Hermes Bot Chat 정보가 현재 설정과 다릅니다." } as const;
  }
  if (!input.persistence && typeof configRoot !== "string") {
    return { error: "기존 Hermes Bot Chat을 확인할 수 없습니다." } as const;
  }
  const profile = persistedProfile ?? configModel;
  const rootId = persistedRoot ?? (typeof configRoot === "string" ? configRoot : undefined);
  if (!profile || !isProfileName(profile)) {
    return { error: "지원하지 않는 Hermes 프로필입니다." } as const;
  }
  try {
    verifyAllowlist(profile);
  } catch {
    return { error: "허용된 Hermes Bot 프로필이 아닙니다." } as const;
  }
  if (!rootId || !isLocalId(rootId)) {
    return { error: "기존 Hermes Bot Chat을 확인할 수 없습니다." } as const;
  }
  return { profile, rootId } as const;
}

async function openSession(
  input: Extract<ProviderInput, { type: "session.open" }>,
  state: ConnectionState,
): Promise<void> {
  const fail = (message: string) => {
    state.emit({ type: "request.failed", requestId: input.requestId, error: { message } });
  };
  const binding = readOpenBinding(input);
  if ("error" in binding) return fail(binding.error);

  const { profile, rootId } = binding;
  const abort = new AbortController();
  const persistence: ProviderPersistence = { version: 1, data: { profile, rootId } };
  const session: BotSessionState = {
    sessionId: input.sessionId,
    profile,
    rootId,
    tipId: "",
    cursor: null,
    seenIds: new Set(),
    userRowClientMessageIds: new Map(),
    promptActive: false,
    broken: false,
    noticeActive: false,
    rowIdentityNoticeActive: false,
    abort,
    syncChain: Promise.resolve(),
    persistence,
    config: input.config,
  };
  state.opening.set(input.sessionId, abort);

  try {
    let initialRows: Array<{ id: number; role: "user" | "assistant"; text: string }> | null = null;
    try {
      initialRows = await state.withGateway(
        profile,
        (rpc) =>
          serializeSync(session, async () => {
            const rows: Array<{ id: number; role: "user" | "assistant"; text: string }> = [];
            const outcome = await scanTranscript(session, state, rpc, (row) => {
              rows.push(row);
            });
            return outcome === "broken" ? null : rows;
          }),
        abort.signal,
      );
    } catch {
      initialRows = null;
    }

    if (state.opening.get(input.sessionId) !== abort || abort.signal.aborted) return;
    if (!initialRows) {
      return fail("기존 Hermes Bot Chat을 확인할 수 없습니다.");
    }

    state.opening.delete(input.sessionId);
    state.sessions.set(input.sessionId, session);
    state.emit({
      type: "session.opened",
      requestId: input.requestId,
      sessionId: input.sessionId,
      capabilities: state.capabilities,
      restoration: "core",
      persistence,
      title: input.config.title,
      cwd: input.config.cwd,
    });
    state.emit({
      type: "session.config",
      sessionId: input.sessionId,
      config: {
        model: profile,
        models: [{ id: profile, label: profileLabel(profile) }],
        modes: [],
        thinkingOptions: [],
        controls: [],
        providerOptions: { botRootId: rootId },
      },
    });
    for (const row of initialRows) publishRow(session, state, row);
    if (!sessionIsLive(session, state)) return;
    state.emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
    void watchSession(session, state);
  } finally {
    if (state.opening.get(input.sessionId) === abort) state.opening.delete(input.sessionId);
  }
}

type PollOutcome =
  | { status: "completed" | "failed"; userRowId: number | null }
  | { status: "unknown" };

async function pollAdmission(
  session: BotSessionState,
  state: ConnectionState,
  admission: Admission,
): Promise<PollOutcome> {
  const { pollIntervalMs, pollTimeoutMs } = state.timers;
  const maxPolls = Math.max(1, Math.ceil(pollTimeoutMs / pollIntervalMs));
  const deadline = performance.now() + pollTimeoutMs;
  const signal = abortSignal.any([session.abort.signal, abortSignal.timeout(pollTimeoutMs)]);
  for (let attempt = 0; attempt < maxPolls; attempt += 1) {
    if (signal.aborted || performance.now() >= deadline) return { status: "unknown" };
    const receipt = await state.withGateway(
      session.profile,
      async (rpc) => {
        const receipt = await readBotReceipt(rpc, admission, true);
        if (receipt.status === "completed" || receipt.status === "failed") {
          const chat = await findBotChat(rpc).catch(() => null);
          if (chat?.rootId !== session.rootId || chat.sessionId !== admission.sessionId) return null;
        }
        return receipt;
      },
      signal,
    ).catch((error) => {
      if (isAbort(error)) return { status: "unknown" as const, userRowId: null };
      return { status: "unknown" as const, userRowId: null };
    });
    if (!receipt || signal.aborted || performance.now() >= deadline) return { status: "unknown" };
    if (receipt.status === "completed" || receipt.status === "failed") {
      return { status: receipt.status, userRowId: receipt.userRowId };
    }
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) return { status: "unknown" };
    try {
      await state.timers.sleep(Math.min(pollIntervalMs, remainingMs), signal);
    } catch {
      return { status: "unknown" };
    }
  }
  return { status: "unknown" };
}

function isPlainTextPart(part: unknown): part is { type: "text"; text: string } {
  if (!part || typeof part !== "object") return false;
  const record = part as Record<string, unknown>;
  return (
    record.type === "text" &&
    typeof record.text === "string" &&
    Object.keys(record).every((key) => key === "type" || key === "text")
  );
}

async function promptSession(
  input: Extract<ProviderInput, { type: "session.prompt" }>,
  state: ConnectionState,
): Promise<void> {
  const session = state.sessions.get(input.sessionId);
  if (!session) return;
  const fail = (message: string) => {
    state.emit({
      type: "session.prompt_result",
      sessionId: input.sessionId,
      clientMessageId: input.prompt.clientMessageId,
      result: { type: "failed", error: { message } },
    });
  };

  const prompt = input.prompt;
  if (session.promptActive) {
    return fail("이전 메시지를 아직 처리하고 있습니다. 잠시 후 다시 시도해 주세요.");
  }
  if (session.broken) {
    return fail("기존 Hermes Bot Chat을 확인할 수 없습니다.");
  }
  if (prompt.delivery !== "auto") {
    return fail("Hermes Bot Chat은 진행 중인 턴에 끼어들 수 없습니다.");
  }
  if (prompt.input.type !== "message") {
    return fail("Hermes Bot Chat은 텍스트 메시지만 보낼 수 있습니다.");
  }
  if (prompt.outputSchema !== undefined) {
    return fail("Hermes Bot Chat은 구조화된 출력을 지원하지 않습니다.");
  }
  const content = prompt.input.content;
  if (!Array.isArray(content) || content.length === 0 || !content.every(isPlainTextPart)) {
    return fail("Hermes Bot Chat은 텍스트 메시지만 보낼 수 있습니다.");
  }
  const text = content.map((part) => part.text).join("\n").trim();
  if (!text) {
    return fail("빈 메시지는 보낼 수 없습니다.");
  }
  if (text.length > MAX_PROMPT_LENGTH) {
    return fail("메시지가 너무 깁니다.");
  }
  if (typeof prompt.clientMessageId !== "string" || !prompt.clientMessageId) {
    return fail("메시지 정보를 확인할 수 없습니다.");
  }

  const dedupeKey = `${session.profile}\0${session.rootId}`;
  let seen = state.submittedClientMessageIds.get(dedupeKey);
  if (!seen) {
    seen = new Set();
    state.submittedClientMessageIds.set(dedupeKey, seen);
  }
  if (seen.has(prompt.clientMessageId)) {
    return fail("같은 메시지를 다시 전송하지 않습니다.");
  }

  const submissionId = createHash("sha256")
    .update(JSON.stringify([session.profile, session.rootId, prompt.clientMessageId]))
    .digest("hex");

  session.promptActive = true;
  try {
    await serializeSync(session, async () => {
      let submission;
      try {
        submission = await state.withGateway(
          session.profile,
          (rpc) => submitExistingBot(rpc, session.rootId, text, submissionId),
          session.abort.signal,
        );
      } catch {
        return fail("Hermes Gateway에 연결할 수 없습니다.");
      }
      if (submission.status === "not_sent") {
        return fail("Hermes Bot Chat이 변경되어 메시지를 보내지 않았습니다.");
      }
      seen.add(prompt.clientMessageId);
      if (submission.status !== "accepted") {
        return fail(
          "전송 확인을 받지 못했습니다. 같은 메시지를 다시 전송하지 않으니 Hermes에서 결과를 확인해 주세요.",
        );
      }

      state.emit({
        type: "session.prompt_result",
        sessionId: input.sessionId,
        clientMessageId: prompt.clientMessageId,
        result: { type: "turn", turnId: submissionId },
      });
      state.emit({
        type: "session.turn",
        sessionId: input.sessionId,
        turnId: submissionId,
        state: "started",
      });

      const admission: Admission = {
        sessionId: submission.sessionId,
        admissionId: submission.admissionId,
      };
      const outcome = await pollAdmission(session, state, admission);

      if (outcome.status === "completed" || outcome.status === "failed") {
        if (outcome.userRowId !== null) {
          session.userRowClientMessageIds.set(outcome.userRowId, prompt.clientMessageId);
        } else {
          reportMissingRowIdentity(session, state);
        }
        try {
          await state.withGateway(
            session.profile,
            async (rpc) => {
              const syncOutcome = await syncTranscript(session, state, rpc);
              if (syncOutcome === "broken") markBroken(session, state);
            },
            session.abort.signal,
          );
        } catch {
          // 확인된 턴은 실패로 바꾸지 않고 이후 poll이 기록을 다시 읽습니다.
        }
      }

      if (!sessionIsLive(session, state)) return;
      if (outcome.status === "completed") {
        state.emit({
          type: "session.turn",
          sessionId: input.sessionId,
          turnId: submissionId,
          state: "completed",
        });
      } else if (outcome.status === "failed") {
        state.emit({
          type: "session.turn",
          sessionId: input.sessionId,
          turnId: submissionId,
          state: "failed",
          error: { message: "Hermes가 이 턴을 완료하지 못했습니다. 자동으로 다시 시도하지 않습니다." },
        });
      } else {
        state.emit({
          type: "session.turn",
          sessionId: input.sessionId,
          turnId: submissionId,
          state: "failed",
          error: {
            message:
              "Hermes 응답을 확인할 수 없습니다. 같은 메시지를 다시 전송하지 않으니 Hermes에서 결과를 확인해 주세요.",
          },
        });
      }
    });
  } finally {
    session.promptActive = false;
  }
}
