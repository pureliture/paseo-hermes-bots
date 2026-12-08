import type { BotMessage } from "../shared/bot";

export type TimelineState = {
  rootId: string;
  sessionId: string;
  messages: BotMessage[];
  olderCursor: string | null;
};

export type LatestSnapshot = {
  rootId: string;
  sessionId: string;
  messages: BotMessage[];
  nextCursor: string | null;
};

export type OlderPage = {
  messages: BotMessage[];
  nextCursor: string | null;
};

export type OlderCapture = {
  rootId: string;
  sessionId: string;
  cursor: string;
};

function freshTimeline(page: LatestSnapshot): TimelineState {
  return {
    rootId: page.rootId,
    sessionId: page.sessionId,
    messages: [...page.messages],
    olderCursor: page.nextCursor,
  };
}

export function mergeLatest(current: TimelineState | null, latest: LatestSnapshot): TimelineState {
  if (!current || current.rootId !== latest.rootId || current.sessionId !== latest.sessionId) {
    return freshTimeline(latest);
  }

  const latestIds = new Set(latest.messages.map((message) => message.id));
  let sharedOldIndex = -1;
  for (const message of latest.messages) {
    const oldIndex = current.messages.findIndex((candidate) => candidate.id === message.id);
    if (oldIndex !== -1) {
      sharedOldIndex = oldIndex;
      break;
    }
  }
  if (sharedOldIndex === -1) return freshTimeline(latest);

  const preserved: BotMessage[] = [];
  const seen = new Set(latestIds);
  for (const message of current.messages.slice(0, sharedOldIndex)) {
    if (!seen.has(message.id)) {
      preserved.push(message);
      seen.add(message.id);
    }
  }

  return {
    rootId: current.rootId,
    sessionId: current.sessionId,
    messages: [...preserved, ...latest.messages],
    olderCursor: preserved.length > 0 ? current.olderCursor : latest.nextCursor,
  };
}

export function mergeOlderPage(
  current: TimelineState | null,
  page: OlderPage,
  captured: OlderCapture,
): TimelineState | null {
  if (
    !current ||
    current.rootId !== captured.rootId ||
    current.sessionId !== captured.sessionId ||
    current.olderCursor !== captured.cursor
  ) {
    return current;
  }

  const existing = new Set(current.messages.map((message) => message.id));
  const prepend: BotMessage[] = [];
  for (const message of page.messages) {
    if (!existing.has(message.id) && !prepend.some((candidate) => candidate.id === message.id)) {
      prepend.push(message);
    }
  }

  return {
    rootId: current.rootId,
    sessionId: current.sessionId,
    messages: [...prepend, ...current.messages],
    olderCursor: page.nextCursor,
  };
}
