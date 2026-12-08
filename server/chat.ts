import type { Admission, BotMessage, BotView } from "../shared/bot";

type TranscriptPage = { reset: boolean; nextCursor: string | null; messages: BotMessage[] };
type ReceiptStatus = NonNullable<Extract<BotView, { status: "ready" }>["receipt"]>;

export type Rpc = (method: string, params: Record<string, unknown>) => Promise<unknown>;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const TITLE = "Bot Chat";
const isLocal = (value: unknown): value is string =>
  typeof value === "string" && /^local-[A-Za-z0-9_-]+$/.test(value);
const localSources = new Set(["local", "cli", "tui", "gui", "acp"]);

export async function findBotChat(rpc: Rpc) {
  const rows = asRecord(await rpc("session.list", { title: TITLE, include_hidden: true }))?.sessions;
  if (Array.isArray(rows) && rows.length === 0) return null;
  const row = Array.isArray(rows) && rows.length === 1 ? asRecord(rows[0]) : null;
  if (
    row?.root_title !== TITLE ||
    typeof row.source !== "string" ||
    !localSources.has(row.source) ||
    !isLocal(row.id) ||
    !isLocal(row.resolved_id)
  ) {
    throw new Error("기존 로컬 Bot Chat을 확인할 수 없습니다.");
  }
  return { rootId: row.id, sessionId: row.resolved_id };
}

export async function readPage(
  rpc: Rpc,
  sessionId: string,
  cursor?: string,
  limit = 40,
  order: "latest" | "oldest" = "latest",
): Promise<TranscriptPage> {
  const result = asRecord(
    await rpc("session.transcript", {
      session_id: sessionId,
      order,
      limit,
      ...(cursor ? { cursor } : {}),
    }),
  );
  if (
    result?.session_id !== sessionId ||
    !Array.isArray(result.rows) ||
    typeof result.reset !== "boolean" ||
    (result.next_cursor !== null && typeof result.next_cursor !== "string")
  ) {
    throw new Error("Bot Chat 기록을 읽을 수 없습니다.");
  }
  const nextCursor = result.next_cursor;
  const messages = result.rows.flatMap((value: unknown): BotMessage[] => {
    const row = asRecord(value);
    return row?.row_kind === "message" &&
      (row.display_kind == null || row.display_kind === "visible") &&
      asRecord(row.display_metadata)?.presentation_suppressed !== true &&
      Number.isSafeInteger(row.row_id) &&
      (row.role === "user" || row.role === "assistant") &&
      typeof row.text === "string" &&
      row.text
      ? [{ id: row.row_id as number, role: row.role, text: row.text }]
      : [];
  });
  return { reset: result.reset, nextCursor, messages };
}

async function detachViewer(rpc: Rpc, snapshot: Record<string, unknown> | null) {
  if (typeof snapshot?.session_id === "string" && typeof snapshot.subscription_id === "string") {
    try {
      await rpc("session.detach", {
        session_id: snapshot.session_id,
        subscription_id: snapshot.subscription_id,
      });
    } catch {
      // Socket teardown handles a lost connection.
    }
  }
}

export async function startExistingOrMissing(rpc: Rpc, requestId: string) {
  if (await findBotChat(rpc)) return { status: "ready" } as const;
  let created: Record<string, unknown> | null = null;
  try {
    created = asRecord(
      await rpc("session.create", {
        title: TITLE,
        hidden: true,
        source: "gui",
        request_id: requestId,
        follow_profile_config: true,
      }),
    );
    const chat = await findBotChat(rpc);
    return { status: chat && chat.sessionId === created?.session_id ? "ready" : "unknown" } as const;
  } catch {
    return { status: "unknown" } as const;
  } finally {
    await detachViewer(rpc, created);
  }
}

export async function submitExistingBot(rpc: Rpc, rootId: string, text: string, submissionId: string) {
  let resumed: Record<string, unknown> | null = null;
  let submitting = false;
  try {
    const chat = await findBotChat(rpc);
    if (!chat || chat.rootId !== rootId) return { status: "not_sent" } as const;
    resumed = asRecord(await rpc("session.resume", { session_id: chat.sessionId, omit_messages: true }));
    const current = await findBotChat(rpc);
    if (
      resumed?.session_id !== chat.sessionId ||
      current?.rootId !== chat.rootId ||
      current.sessionId !== chat.sessionId
    ) {
      return { status: "not_sent" } as const;
    }
    submitting = true;
    const result = asRecord(
      await rpc("prompt.submit", { session_id: chat.sessionId, text, submission_id: submissionId }),
    );
    const admissionId = result?.admission_id;
    if (typeof admissionId !== "string" || !admissionId || admissionId.length > 160) {
      return { status: "unknown" } as const;
    }
    const after = await findBotChat(rpc);
    if (after?.rootId !== chat.rootId || after.sessionId !== chat.sessionId) {
      return { status: "unknown" } as const;
    }
    return { status: "accepted" as const, sessionId: chat.sessionId, admissionId };
  } catch {
    return submitting ? { status: "unknown" } as const : { status: "not_sent" } as const;
  } finally {
    await detachViewer(rpc, resumed);
  }
}

export type BotReceipt = { status: ReceiptStatus; userRowId: number | null };

export async function readBotReceipt(
  rpc: Rpc,
  admission: Admission,
  includeResult = false,
): Promise<BotReceipt> {
  try {
    const receipt = asRecord(
      await rpc("prompt.receipt", {
        session_id: admission.sessionId,
        admission_id: admission.admissionId,
        ...(includeResult ? { include_result: true } : {}),
      }),
    );
    const ref = asRecord(receipt?.ref);
    if (receipt?.admission_id !== admission.admissionId || ref?.session_id !== admission.sessionId) {
      return { status: "unknown" as const, userRowId: null };
    }
    const persistedTurn = asRecord(asRecord(receipt.result)?.persisted_turn);
    const userRowId =
      Number.isSafeInteger(persistedTurn?.user_row_id) && (persistedTurn?.user_row_id as number) > 0
        ? (persistedTurn?.user_row_id as number)
        : null;
    if (receipt.status === "queued" || receipt.status === "started") {
      return { status: receipt.status, userRowId };
    }
    if (receipt.status === "terminal") {
      if (receipt.outcome === "completed") return { status: "completed" as const, userRowId };
      if (typeof receipt.outcome === "string" && receipt.outcome.length > 0) {
        return { status: "failed" as const, userRowId };
      }
    }
    return { status: "unknown" as const, userRowId };
  } catch {
    return { status: "unknown" as const, userRowId: null };
  }
}

async function readReceipt(rpc: Rpc, admission: Admission): Promise<ReceiptStatus> {
  return (await readBotReceipt(rpc, admission)).status;
}

export async function readBotView(rpc: Rpc, admission?: Admission): Promise<BotView> {
  const chat = await findBotChat(rpc);
  if (!chat) return { status: "missing" };
  const page = await readPage(rpc, chat.sessionId);
  const receipt = admission ? await readReceipt(rpc, admission) : undefined;
  return {
    status: "ready",
    rootId: chat.rootId,
    sessionId: chat.sessionId,
    ...page,
    ...(receipt ? { receipt } : {}),
  };
}
