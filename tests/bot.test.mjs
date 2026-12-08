import assert from "node:assert/strict";
import test from "node:test";
import { profile } from "../shared/bot.ts";
import {
  findBotChat,
  readBotView,
  readPage,
  startExistingOrMissing,
  submitExistingBot,
} from "../server/chat.ts";
import { parseAttach } from "../server/gateway.ts";
import { configuredBotProfiles } from "../server/allowlist.ts";
import { mergeLatest, mergeOlderPage } from "../client/timeline.ts";
import {
  NOT_SENT_NOTICE,
  UNKNOWN_NOTICE,
  beginSend,
  createBotStateStore,
  settleSend,
} from "../client/bot-state.ts";
import {
  allowedBot,
  filterBotList,
  initialAllowedProfile,
  sortBotList,
} from "../client/bot-roster.ts";

const rootId = "local-root-1";
const tipId = "local-tip-1";
const canonicalRow = {
  root_title: "Bot Chat",
  source: "local",
  id: rootId,
  resolved_id: tipId,
};
const listResponse = { sessions: [canonicalRow] };

function mockRpc(handlers) {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({ method, params });
    const handler = handlers[method];
    if (!handler) throw new Error(`unexpected RPC method: ${method}`);
    return handler(params, calls.length);
  };
  return { calls, rpc };
}

function message(id, role, text, extra = {}) {
  return {
    row_kind: "message",
    display_kind: "visible",
    row_id: id,
    role,
    text,
    ...extra,
  };
}

function transcript(rows, nextCursor = "cursor-next", reset = true, sessionId = tipId) {
  return { session_id: sessionId, rows, next_cursor: nextCursor, reset };
}

function attachFixture(profile = "demo", overrides = {}) {
  return JSON.stringify({
    state: "ready",
    url: "ws://127.0.0.1:43111/api/ws",
    protocol: "hermes-gateway-v1",
    protocols: ["hermes-gateway-v1", "hermes-gateway-ticket.abcXYZ012-._~"],
    ticket: "abcXYZ012-._~",
    endpoint: { profile_id: `/Users/example/.hermes/profiles/${profile}` },
    ...overrides,
  });
}

test("wire profile grammar rejects default and malformed names; allowlist fails closed", () => {
  assert.equal(profile.safeParse("demo").success, true);
  assert.equal(profile.safeParse("research_1").success, true);
  assert.equal(profile.safeParse("default").success, false);
  assert.equal(profile.safeParse("Demo").success, false);

  const previous = process.env.PASEO_HERMES_BOT_PROFILES;
  try {
    delete process.env.PASEO_HERMES_BOT_PROFILES;
    assert.deepEqual(configuredBotProfiles(), []);
    process.env.PASEO_HERMES_BOT_PROFILES = "demo,research_1";
    assert.deepEqual(configuredBotProfiles(), ["demo", "research_1"]);
    process.env.PASEO_HERMES_BOT_PROFILES = "demo,default";
    assert.deepEqual(configuredBotProfiles(), []);
    process.env.PASEO_HERMES_BOT_PROFILES = "";
    assert.deepEqual(configuredBotProfiles(), []);
  } finally {
    if (previous === undefined) delete process.env.PASEO_HERMES_BOT_PROFILES;
    else process.env.PASEO_HERMES_BOT_PROFILES = previous;
  }
});

test("canonical lookup distinguishes absent from invalid and cross-source rows", async () => {
  const absent = mockRpc({ "session.list": () => ({ sessions: [] }) });
  assert.equal(await findBotChat(absent.rpc), null);

  for (const source of ["local", "cli", "tui", "gui", "acp"]) {
    const accepted = mockRpc({ "session.list": () => ({ sessions: [{ ...canonicalRow, source }] }) });
    assert.deepEqual(await findBotChat(accepted.rpc), { rootId, sessionId: tipId });
  }

  const invalidCases = [
    { sessions: [{ ...canonicalRow, source: "slack" }] },
    { sessions: [{ ...canonicalRow, source: "tool" }] },
    { sessions: [{ ...canonicalRow, id: "global-root" }] },
    { sessions: [canonicalRow, { ...canonicalRow, id: "local-root-2" }] },
    { sessions: [{ ...canonicalRow, root_title: "Other" }] },
  ];
  for (const response of invalidCases) {
    const { calls, rpc } = mockRpc({ "session.list": () => response });
    await assert.rejects(() => findBotChat(rpc), /확인할 수 없습니다/);
    assert.equal(calls.length, 1);
  }
});

test("lookup refusal prevents creation", async () => {
  const { calls, rpc } = mockRpc({
    "session.list": () => {
      throw new Error("transport refused");
    },
  });

  await assert.rejects(() => startExistingOrMissing(rpc, "request-1"), /transport refused/);
  assert.equal(calls.some((call) => call.method === "session.create"), false);
});

test("existing Bot Chat is ready without creation", async () => {
  const { calls, rpc } = mockRpc({ "session.list": () => listResponse });

  assert.deepEqual(await startExistingOrMissing(rpc, "request-1"), { status: "ready" });
  assert.deepEqual(
    calls.map((call) => call.method),
    ["session.list"],
  );
});

test("confirmed absence creates once with exact params, verifies, and cleanly detaches", async () => {
  let listCalls = 0;
  const { calls, rpc } = mockRpc({
    "session.list": () => {
      listCalls += 1;
      return listCalls === 1 ? { sessions: [] } : listResponse;
    },
    "session.create": () => ({ session_id: tipId, subscription_id: "created-subscription" }),
    "session.detach": () => ({ detached: true }),
  });

  assert.deepEqual(await startExistingOrMissing(rpc, "request-1"), { status: "ready" });
  assert.deepEqual(
    calls.map((call) => call.method),
    ["session.list", "session.create", "session.list", "session.detach"],
  );
  assert.deepEqual(calls[1].params, {
    title: "Bot Chat",
    hidden: true,
    source: "gui",
    request_id: "request-1",
    follow_profile_config: true,
  });
  assert.deepEqual(calls[3].params, {
    session_id: tipId,
    subscription_id: "created-subscription",
  });
  assert.equal(Object.hasOwn(calls[3].params, "end_reason"), false);
});

test("readPage uses cursor transcript fields and filters malformed or suppressed rows", async () => {
  const omittedKind = message(1, "user", "보임");
  delete omittedKind.display_kind;
  const nullKind = message(4, "assistant", "응답", { display_kind: null });
  const rows = [
    omittedKind,
    message(2, "assistant", "숨김", { display_kind: "hidden" }),
    { row_kind: "receipt", row_id: 3, role: "assistant", text: "무시" },
    nullKind,
    message(5, "assistant", "알 수 없는 종류", { display_kind: "unknown" }),
    message(6, "assistant", "표시 억제", { display_metadata: { presentation_suppressed: true } }),
    ["malformed"],
  ];
  const { calls, rpc } = mockRpc({
    "session.transcript": () => transcript(rows, "cursor-older", false),
  });

  const page = await readPage(rpc, tipId, "cursor-current");

  assert.deepEqual(calls[0].params, {
    session_id: tipId,
    order: "latest",
    limit: 40,
    cursor: "cursor-current",
  });
  assert.deepEqual(page, {
    reset: false,
    nextCursor: "cursor-older",
    messages: [
      { id: 1, role: "user", text: "보임" },
      { id: 4, role: "assistant", text: "응답" },
    ],
  });
});

test("watcher view reads external late transcript rows and receipt without result payload", async () => {
  const rows = [message(1, "user", "외부에서 추가된 메시지")];
  let receiptCalls = 0;
  const admission = { sessionId: tipId, admissionId: "adm-1" };
  const { calls, rpc } = mockRpc({
    "session.list": () => listResponse,
    "session.transcript": () => transcript(rows),
    "prompt.receipt": () => {
      receiptCalls += 1;
      return receiptCalls === 1
        ? { admission_id: "adm-1", status: "queued", ref: { session_id: tipId, profile_id: "/profile/demo" } }
        : { admission_id: "adm-1", status: "terminal", outcome: "completed", ref: { session_id: tipId, profile_id: "/profile/demo" } };
    },
  });

  const first = await readBotView(rpc, admission);
  assert.equal(first.status, "ready");
  assert.equal(first.receipt, "queued");
  assert.equal(first.messages.length, 1);

  rows.push(message(2, "assistant", "늦게 도착한 응답"));
  const second = await readBotView(rpc, admission);
  assert.equal(second.status, "ready");
  assert.equal(second.receipt, "completed");
  assert.deepEqual(
    second.messages.map((row) => row.id),
    [1, 2],
  );

  const receiptParams = calls.filter((call) => call.method === "prompt.receipt").map((call) => call.params);
  assert.deepEqual(receiptParams, [
    { session_id: tipId, admission_id: "adm-1" },
    { session_id: tipId, admission_id: "adm-1" },
  ]);
});

test("malformed or missing receipt display data maps to unknown", async () => {
  const admission = { sessionId: tipId, admissionId: "adm-1" };
  const { rpc } = mockRpc({
    "session.list": () => listResponse,
    "session.transcript": () => transcript([message(1, "user", "질문")]),
    "prompt.receipt": () => ({ status: "terminal", outcome: "completed", ref: { session_id: tipId, profile_id: "/profile/demo" } }),
  });

  const view = await readBotView(rpc, admission);
  assert.equal(view.status, "ready");
  assert.equal(view.receipt, "unknown");
});

test("terminal receipt outcome maps cancelled to failed and missing outcome to unknown", async () => {
  const admission = { sessionId: tipId, admissionId: "adm-1" };
  const cases = [
    { receipt: { admission_id: "adm-1", status: "terminal", outcome: "cancelled", ref: { session_id: tipId, profile_id: "/profile/demo" } }, expected: "failed" },
    { receipt: { admission_id: "adm-1", status: "terminal", ref: { session_id: tipId, profile_id: "/profile/demo" } }, expected: "unknown" },
  ];

  for (const { receipt, expected } of cases) {
    const { rpc } = mockRpc({
      "session.list": () => listResponse,
      "session.transcript": () => transcript([message(1, "user", "질문")]),
      "prompt.receipt": () => receipt,
    });
    const view = await readBotView(rpc, admission);
    assert.equal(view.status, "ready");
    assert.equal(view.receipt, expected);
  }
});

test("accepted submit verifies canonical session before and after and detaches without end_reason", async () => {
  const { calls, rpc } = mockRpc({
    "session.list": () => listResponse,
    "session.resume": () => ({ session_id: tipId, subscription_id: "resume-subscription" }),
    "prompt.submit": () => ({ admission_id: "adm-accepted" }),
    "session.detach": () => ({ detached: true }),
  });

  const result = await submitExistingBot(rpc, rootId, "안녕하세요", "submission-1");

  assert.deepEqual(result, { status: "accepted", sessionId: tipId, admissionId: "adm-accepted" });
  assert.deepEqual(
    calls.map((call) => call.method),
    ["session.list", "session.resume", "session.list", "prompt.submit", "session.list", "session.detach"],
  );
  assert.deepEqual(calls[1].params, { session_id: tipId, omit_messages: true });
  assert.deepEqual(calls[3].params, {
    session_id: tipId,
    text: "안녕하세요",
    submission_id: "submission-1",
  });
  assert.deepEqual(calls[5].params, {
    session_id: tipId,
    subscription_id: "resume-subscription",
  });
  assert.equal(Object.hasOwn(calls[5].params, "end_reason"), false);
});

test("canonical swap before submit returns not_sent and never executes prompt", async () => {
  let listCalls = 0;
  let submitCalls = 0;
  const { calls, rpc } = mockRpc({
    "session.list": () => {
      listCalls += 1;
      return listCalls === 1
        ? listResponse
        : { sessions: [{ ...canonicalRow, resolved_id: "local-tip-2" }] };
    },
    "session.resume": () => ({ session_id: tipId, subscription_id: "resume-subscription" }),
    "prompt.submit": () => {
      submitCalls += 1;
      return { admission_id: "adm-should-not-exist" };
    },
    "session.detach": () => ({ detached: true }),
  });

  assert.deepEqual(await submitExistingBot(rpc, rootId, "안녕하세요", "submission-1"), {
    status: "not_sent",
  });
  assert.equal(submitCalls, 0);
  assert.equal(calls.some((call) => call.method === "session.detach"), true);
});


test("canonical swap during submit is unknown after one admission attempt", async () => {
  let rotated = false;
  const { calls, rpc } = mockRpc({
    "session.list": () => rotated ? { sessions: [{ ...canonicalRow, id: "local-new-root" }] } : listResponse,
    "session.resume": () => ({ session_id: tipId, subscription_id: "resume-subscription" }),
    "prompt.submit": () => {
      rotated = true;
      return { admission_id: "adm-accepted" };
    },
    "session.detach": () => ({ detached: true }),
  });
  assert.deepEqual(await submitExistingBot(rpc, rootId, "hello", "submission-1"), { status: "unknown" });
  assert.equal(calls.filter((call) => call.method === "prompt.submit").length, 1);
  assert.equal(calls.at(-1).method, "session.detach");
});

test("lost submit acknowledgement is unknown and is not re-executed", async () => {
  let submitCalls = 0;
  const { calls, rpc } = mockRpc({
    "session.list": () => listResponse,
    "session.resume": () => ({ session_id: tipId, subscription_id: "resume-subscription" }),
    "prompt.submit": () => {
      submitCalls += 1;
      throw new Error("socket lost");
    },
    "session.detach": () => ({ detached: true }),
  });

  assert.deepEqual(await submitExistingBot(rpc, rootId, "같은 메시지", "submission-1"), {
    status: "unknown",
  });
  assert.equal(submitCalls, 1);
  assert.equal(calls.filter((call) => call.method === "prompt.submit").length, 1);
});

test("timeline merge preserves loaded older rows across repeated and rolling latest", () => {
  const initialLatest = {
    rootId,
    sessionId: tipId,
    nextCursor: "latest-cursor",
    messages: [
      { id: 3, role: "user", text: "셋" },
      { id: 4, role: "assistant", text: "넷" },
    ],
  };
  const withOlder = {
    rootId,
    sessionId: tipId,
    olderCursor: "older-cursor",
    messages: [
      { id: 1, role: "user", text: "하나" },
      { id: 2, role: "assistant", text: "둘" },
      ...initialLatest.messages,
    ],
  };

  const repeated = mergeLatest(withOlder, initialLatest);
  assert.deepEqual(
    repeated.messages.map((message) => message.id),
    [1, 2, 3, 4],
  );
  assert.equal(repeated.olderCursor, "older-cursor");

  const rolling = mergeLatest(repeated, {
    ...initialLatest,
    messages: [
      { id: 4, role: "assistant", text: "넷" },
      { id: 5, role: "assistant", text: "다섯" },
    ],
    nextCursor: "latest-cursor-2",
  });
  assert.deepEqual(
    rolling.messages.map((message) => message.id),
    [1, 2, 3, 4, 5],
  );
  assert.equal(rolling.olderCursor, "older-cursor");
});

test("timeline resets on unrelated snapshot and root or session rotation", () => {
  const current = {
    rootId,
    sessionId: tipId,
    olderCursor: "older-cursor",
    messages: [{ id: 1, role: "user", text: "하나" }],
  };
  const unrelated = mergeLatest(current, {
    rootId,
    sessionId: tipId,
    olderCursor: undefined,
    nextCursor: null,
    messages: [{ id: 9, role: "user", text: "아홉" }],
  });
  assert.deepEqual(
    unrelated.messages.map((message) => message.id),
    [9],
  );

  const rotated = mergeLatest(current, {
    rootId,
    sessionId: "local-tip-2",
    nextCursor: "new-cursor",
    messages: [{ id: 10, role: "assistant", text: "새 session" }],
  });
  assert.deepEqual(rotated, {
    rootId,
    sessionId: "local-tip-2",
    olderCursor: "new-cursor",
    messages: [{ id: 10, role: "assistant", text: "새 session" }],
  });
});

test("older merge prepends overlap-free rows and ignores stale captures", () => {
  const current = {
    rootId,
    sessionId: tipId,
    olderCursor: "cursor-1",
    messages: [
      { id: 3, role: "user", text: "셋" },
      { id: 4, role: "assistant", text: "넷" },
    ],
  };
  const captured = { rootId, sessionId: tipId, cursor: "cursor-1" };
  const merged = mergeOlderPage(
    current,
    {
      nextCursor: "cursor-0",
      messages: [
        { id: 1, role: "user", text: "하나" },
        { id: 2, role: "assistant", text: "둘" },
        { id: 3, role: "user", text: "셋" },
      ],
    },
    captured,
  );
  assert.deepEqual(
    merged.messages.map((message) => message.id),
    [1, 2, 3, 4],
  );
  assert.equal(merged.olderCursor, "cursor-0");

  const stale = mergeOlderPage(
    current,
    { nextCursor: "cursor-stale", messages: [{ id: 0, role: "user", text: "stale" }] },
    { rootId, sessionId: tipId, cursor: "cursor-other" },
  );
  assert.equal(stale, current);
});

test("parseAttach accepts normalized arbitrary supported profile and rejects hostile targets", () => {
  const profileName = "research_1";
  const accepted = parseAttach(attachFixture(profileName), profileName);
  assert.equal(accepted.url, "ws://127.0.0.1:43111/api/ws");

  const rejected = [
    attachFixture("otherprofile"),
    attachFixture("research_1", { url: "ws://192.168.1.20:43111/api/ws" }),
    attachFixture("research_1", { url: "ws://user@127.0.0.1:43111/api/ws" }),
    attachFixture("research_1", { url: "http://127.0.0.1:43111/api/ws" }),
    attachFixture("research_1", { url: "ws://127.0.0.1:43111/api/ws?token=1" }),
  ];
  for (const fixture of rejected) {
    assert.throws(() => parseAttach(fixture, "research_1"), /Hermes Gateway에 연결할 수 없습니다/);
  }
});

test("bot state store isolates owners and notifies only the same profile key", () => {
  const store = createBotStateStore();
  let demoNotifications = 0;
  let researchNotifications = 0;
  const unsubscribeDemo = store.subscribe("demo", () => {
    demoNotifications += 1;
  });
  store.subscribe("research", () => {
    researchNotifications += 1;
  });

  const emptyA = store.get("demo");
  const emptyB = store.get("unknown-owner");
  assert.equal(emptyA, emptyB);
  assert.deepEqual(emptyA, { draft: "", notice: "", sendBusy: false, startBusy: false });

  store.update("demo", (state) => ({ ...state, draft: "A draft" }));
  assert.equal(demoNotifications, 1);
  assert.equal(researchNotifications, 0);
  assert.equal(store.get("demo").draft, "A draft");
  assert.equal(store.get("research").draft, "");

  store.update("research", (state) => ({ ...state, draft: "B draft" }));
  assert.equal(demoNotifications, 1);
  assert.equal(researchNotifications, 1);
  assert.equal(store.get("demo").draft, "A draft");
  assert.equal(store.get("research").draft, "B draft");

  unsubscribeDemo();
  store.update("demo", (state) => ({ ...state, notice: "owner-only" }));
  assert.equal(demoNotifications, 1);
  assert.equal(store.get("research").notice, "");
});

test("deferred send acknowledgement resolves original owner, admission, and draft generation", () => {
  const store = createBotStateStore();
  store.update("demo", (state) => ({ ...state, draft: "A 첫 메시지" }));

  const firstText = beginSend(store, "demo", true);
  assert.equal(firstText, "A 첫 메시지");
  assert.equal(store.get("demo").sendBusy, true);
  assert.equal(beginSend(store, "demo", true), null);

  store.update("research", (state) => ({ ...state, draft: "B draft" }));
  settleSend(store, "demo", firstText, {
    status: "accepted",
    sessionId: tipId,
    admissionId: "adm-a-1",
  });

  assert.deepEqual(store.get("demo").admission, { sessionId: tipId, admissionId: "adm-a-1" });
  assert.equal(store.get("demo").draft, "");
  assert.equal(store.get("demo").sendBusy, false);
  assert.equal(store.get("research").draft, "B draft");
  assert.equal(store.get("research").admission, undefined);
  assert.equal(store.get("research").sendBusy, false);

  store.update("demo", (state) => ({ ...state, draft: "A 두 번째 메시지" }));
  const secondText = beginSend(store, "demo", true);
  assert.equal(secondText, "A 두 번째 메시지");
  store.update("demo", (state) => ({ ...state, draft: "전송 중에 유지해야 할 새 draft" }));

  settleSend(store, "demo", secondText, {
    status: "accepted",
    sessionId: tipId,
    admissionId: "adm-a-2",
  });

  assert.deepEqual(store.get("demo").admission, { sessionId: tipId, admissionId: "adm-a-2" });
  assert.equal(store.get("demo").draft, "전송 중에 유지해야 할 새 draft");
  assert.equal(store.get("research").draft, "B draft");
});

test("not_sent preserves draft while unknown clears only the unchanged submitted draft", () => {
  const store = createBotStateStore();
  store.update("demo", (state) => ({ ...state, draft: "보존할 메시지" }));
  const notSentText = beginSend(store, "demo", true);
  settleSend(store, "demo", notSentText, { status: "not_sent" });
  assert.equal(store.get("demo").draft, "보존할 메시지");
  assert.equal(store.get("demo").notice, NOT_SENT_NOTICE);
  assert.equal(store.get("demo").sendBusy, false);

  store.update("demo", (state) => ({
    ...state,
    notice: "",
    admission: { sessionId: tipId, admissionId: "adm-old" },
  }));
  const unknownText = beginSend(store, "demo", true);
  settleSend(store, "demo", unknownText, { status: "unknown" });
  assert.equal(store.get("demo").draft, "");
  assert.equal(store.get("demo").admission, undefined);
  assert.equal(store.get("demo").notice, UNKNOWN_NOTICE);
  assert.equal(store.get("demo").sendBusy, false);
});

test("URL candidate resolver admits only an explicit allowed profile before watch or start can mount", () => {
  const bots = [
    { profile: "demo", label: "Demo" },
    { profile: "research", label: "Research" },
  ];

  assert.equal(initialAllowedProfile(undefined, bots), null);
  assert.equal(initialAllowedProfile("default", bots), null);
  assert.equal(initialAllowedProfile("Demo", bots), null);
  assert.equal(initialAllowedProfile("missing", bots), null);
  assert.equal(initialAllowedProfile("demo", bots), "demo");

  assert.equal(allowedBot(null, bots), null);
  assert.equal(allowedBot("default", bots), null);
  assert.equal(allowedBot("missing", bots), null);
  assert.deepEqual(allowedBot("demo", bots), bots[0]);
});

test("bot roster sorting and partial search use label and profile without hiding unrelated owners", () => {
  const bots = sortBotList([
    { profile: "zeta", label: "Zulu" },
    { profile: "alpha", label: "가나" },
    { profile: "beta", label: "Alpha" },
  ]);
  assert.deepEqual(
    bots.map((bot) => bot.profile),
    ["alpha", "beta", "zeta"],
  );
  assert.deepEqual(
    filterBotList(bots, "ulu").map((bot) => bot.profile),
    ["zeta"],
  );
  assert.deepEqual(
    filterBotList(bots, "zet").map((bot) => bot.profile),
    ["zeta"],
  );
  assert.deepEqual(
    filterBotList(bots, "가").map((bot) => bot.profile),
    ["alpha"],
  );
  assert.deepEqual(filterBotList(bots, "없는 검색어"), []);
});
