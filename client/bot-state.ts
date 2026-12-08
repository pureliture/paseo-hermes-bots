import { useCallback, useSyncExternalStore } from "react";
import type { Admission } from "../shared/bot";

export type BotChatState = {
  draft: string;
  admission?: Admission;
  notice: string;
  sendBusy: boolean;
  startBusy: boolean;
};

export type SendBotResult =
  | { status: "accepted"; sessionId: string; admissionId: string }
  | { status: "not_sent" }
  | { status: "unknown" };

export const NOT_SENT_NOTICE = "보내지 않았습니다. 대상 Bot Chat이 바뀌었거나 연결할 수 없습니다.";
export const UNKNOWN_NOTICE = "처리 여부를 확인하지 못했습니다. 다시 보내지 말고 상태를 확인하세요.";
export const START_UNKNOWN_NOTICE = "시작 여부를 확인하지 못했습니다. 잠시 후 상태를 확인하세요.";

const EMPTY: BotChatState = { draft: "", notice: "", sendBusy: false, startBusy: false };

function isEmptyState(state: BotChatState) {
  return (
    state.draft === "" &&
    state.admission === undefined &&
    state.notice === "" &&
    !state.sendBusy &&
    !state.startBusy
  );
}

export function createBotStateStore() {
  const states = new Map<string, BotChatState>();
  const listeners = new Map<string, Set<() => void>>();

  const notify = (profile: string) => {
    for (const listener of listeners.get(profile) ?? []) {
      listener();
    }
  };

  return {
    get(profile: string): BotChatState {
      return states.get(profile) ?? EMPTY;
    },

    update(profile: string, fn: (current: BotChatState) => BotChatState) {
      const next = fn(states.get(profile) ?? EMPTY);
      if (isEmptyState(next)) states.delete(profile);
      else states.set(profile, next);
      notify(profile);
    },

    subscribe(profile: string, listener: () => void) {
      let scoped = listeners.get(profile);
      if (!scoped) {
        scoped = new Set();
        listeners.set(profile, scoped);
      }
      scoped.add(listener);
      return () => {
        const current = listeners.get(profile);
        current?.delete(listener);
        if (current?.size === 0) listeners.delete(profile);
      };
    },
  };
}

export type BotStateStore = ReturnType<typeof createBotStateStore>;

export function useBotChatState(store: BotStateStore, profile: string) {
  const subscribe = useCallback(
    (listener: () => void) => store.subscribe(profile, listener),
    [store, profile],
  );
  const getSnapshot = useCallback(() => store.get(profile), [store, profile]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function beginSend(store: BotStateStore, profile: string, ready: boolean) {
  const sent = store.get(profile);
  if (!ready || !sent.draft.trim() || sent.sendBusy) return null;
  const text = sent.draft;
  store.update(profile, (state) => ({ ...state, notice: "", sendBusy: true }));
  return text;
}

export function settleSend(
  store: BotStateStore,
  profile: string,
  text: string,
  result: SendBotResult,
) {
  store.update(profile, (state) =>
    result.status === "accepted"
      ? {
          ...state,
          sendBusy: false,
          admission: { sessionId: result.sessionId, admissionId: result.admissionId },
          draft: state.draft === text ? "" : state.draft,
          notice: "",
        }
      : result.status === "not_sent"
        ? { ...state, sendBusy: false, notice: NOT_SENT_NOTICE }
        : {
            ...state,
            sendBusy: false,
            admission: undefined,
            draft: state.draft === text ? "" : state.draft,
            notice: UNKNOWN_NOTICE,
          },
  );
}
