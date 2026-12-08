import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createBotConnection } from "../server/provider.ts";
import { assertSameDaemon, openNativeBot, selectImportableSession } from "../server/native-bot.ts";

const testPaseoHome = await mkdtemp(join(tmpdir(), "paseo-hermes-bot-test-home-"));
process.env.PASEO_HOME = testPaseoHome;
process.env.PASEO_HERMES_BOT_PROFILES = "demo,research";
after(async () => {
  await rm(testPaseoHome, { recursive: true, force: true });
});

const rootId = "local-root-1";
const tipId = "local-tip-1";
const capabilities = ["prompt.message", "session.persistence", "session.list"];

function row(id, role, text) {
  return {
    row_kind: "message",
    display_kind: "visible",
    row_id: id,
    role,
    text,
  };
}

function receiptFixture(admissionId, sessionId, receipt) {
  return {
    admission_id: admissionId,
    status: receipt.status ?? "terminal",
    outcome: receipt.outcome ?? "completed",
    ref: { session_id: sessionId, profile_id: "/isolated/profiles/demo" },
    ...(receipt.includePersisted === false
      ? {}
      : { result: { persisted_turn: { user_row_id: receipt.userRowId ?? null } }, usage: {} }),
  };
}

function createGatewayHarness(options = {}) {
  const state = {
    rootId: options.rootId ?? rootId,
    tipId: options.tipId ?? tipId,
    rows: [...(options.rows ?? [])],
    submitCalls: 0,
    receiptCalls: 0,
    submitError: options.submitError ?? null,
    receipt: options.receipt ?? { status: "terminal", outcome: "completed", userRowId: 3 },
    missing: options.missing ?? false,
  };
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === "session.list") {
      return {
        sessions: state.missing
          ? []
          : [{ root_title: "Bot Chat", source: "local", id: state.rootId, resolved_id: state.tipId }],
      };
    }
    if (method === "session.transcript") {
      const after = params.cursor ? Number(params.cursor) : 0;
      const rows = state.rows
        .filter((candidate) => candidate.row_id > after)
        .sort((left, right) => left.row_id - right.row_id)
        .slice(0, params.limit);
      const next = rows.length > 0 ? rows[rows.length - 1].row_id : after;
      return {
        session_id: params.session_id,
        rows,
        next_cursor: String(next),
        reset: params.cursor === undefined,
      };
    }
    if (method === "session.resume") {
      return { session_id: state.tipId, subscription_id: "subscription-1" };
    }
    if (method === "session.detach") return { detached: true };
    if (method === "prompt.submit") {
      state.submitCalls += 1;
      if (state.submitError) throw state.submitError;
      return { admission_id: "adm-1" };
    }
    if (method === "prompt.receipt") {
      state.receiptCalls += 1;
      options.onReceipt?.(state);
      return receiptFixture(params.admission_id, params.session_id, state.receipt);
    }
    throw new Error(`unexpected gateway method: ${method}`);
  };
  const withGateway = async (_profile, run) => await run(rpc);
  return { state, calls, rpc, withGateway };
}

function createProviderHarness(options = {}) {
  const gateway = createGatewayHarness(options);
  const events = [];
  const connection = createBotConnection(capabilities, gateway.withGateway, {
    watchIntervalMs: 5,
    pollIntervalMs: 1,
    pollTimeoutMs: 30,
  });
  connection.onEvent((event) => events.push(event));
  return { ...gateway, events, connection };
}

function sessionConfig(profile = "demo", root = rootId) {
  return {
    cwd: "/tmp/hermes-bot-provider-test",
    env: {},
    mcpServers: {},
    settings: {},
    persist: true,
    model: profile,
    providerOptions: { botRootId: root },
  };
}

function openInput(overrides = {}) {
  return {
    type: "session.open",
    requestId: "open-1",
    sessionId: "provider-session-1",
    config: sessionConfig(),
    history: "skip",
    ...overrides,
  };
}

function promptInput(text, clientMessageId = "client-message-1") {
  return {
    type: "session.prompt",
    sessionId: "provider-session-1",
    prompt: {
      clientMessageId,
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text }] },
    },
  };
}

async function waitForEvent(events, predicate, timeoutMs = 1000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const found = events.find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`timed out waiting for provider event; saw ${events.map((event) => event.type).join(",")}`);
}

async function waitForCondition(predicate, timeoutMs = 1000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("timed out waiting for condition");
}

async function openReady(harness, input = openInput()) {
  await harness.connection.send(input);
  return await waitForEvent(harness.events, (event) => event.type === "session.ready");
}

test("session.list exposes the canonical Bot Chat with versioned persistence for import discovery", async (t) => {
  const previousProfiles = process.env.PASEO_HERMES_BOT_PROFILES;
  process.env.PASEO_HERMES_BOT_PROFILES = "demo";
  t.after(() => {
    if (previousProfiles === undefined) delete process.env.PASEO_HERMES_BOT_PROFILES;
    else process.env.PASEO_HERMES_BOT_PROFILES = previousProfiles;
  });
  const harness = createProviderHarness({ rows: [row(1, "user", "seed 질문")] });
  t.after(() => harness.connection.close());

  await harness.connection.send({ type: "sessions", requestId: "sessions-1", query: "dem", limit: 5 });
  const event = await waitForEvent(harness.events, (candidate) => candidate.type === "sessions");

  assert.equal(event.sessions.length, 1);
  assert.deepEqual(event.sessions[0].persistence, { version: 1, data: { profile: "demo", rootId } });
  assert.equal(event.sessions[0].title, "Demo");
  assert.equal(event.sessions[0].cwd.endsWith(join("plugin-data", "paseo-hermes-bot-mode", "bots", "demo")), true);
});

test("seeded Bot Chat replays before ready even when core asks to skip history", async (t) => {
  const harness = createProviderHarness({ rows: [row(1, "user", "seed 질문"), row(2, "assistant", "seed 응답")] });
  t.after(() => harness.connection.close());

  await openReady(harness);

  const types = harness.events.map((event) => event.type);
  const opened = types.indexOf("session.opened");
  const config = types.indexOf("session.config");
  const firstTimeline = types.indexOf("timeline.item");
  const ready = types.indexOf("session.ready");
  assert.equal(opened !== -1 && opened < config && config < firstTimeline && firstTimeline < ready, true);
  const items = harness.events.filter((event) => event.type === "timeline.item").map((event) => event.item);
  assert.deepEqual(items, [
    { type: "user_message", id: `hermes:${rootId}:1`, text: "seed 질문" },
    { type: "assistant_message", id: `hermes:${rootId}:2`, text: "seed 응답" },
  ]);
  const openedEvent = harness.events.find((event) => event.type === "session.opened");
  assert.equal(openedEvent.restoration, "core");
  assert.deepEqual(openedEvent.persistence, { version: 1, data: { profile: "demo", rootId } });
  const transcriptOrders = harness.calls.filter((call) => call.method === "session.transcript").map((call) => call.params.order);
  assert.equal(transcriptOrders.every((order) => order === "oldest"), true);
});

test("disallowed profiles and a different canonical root fail closed without opening a session", async (t) => {
  const disallowed = createProviderHarness();
  t.after(() => disallowed.connection.close());
  await disallowed.connection.send(openInput({ config: sessionConfig("notallowed") }));
  await waitForEvent(disallowed.events, (event) => event.type === "request.failed");
  assert.equal(disallowed.events.some((event) => event.type === "session.opened"), false);
  assert.equal(disallowed.calls.some((call) => call.method === "session.list"), false);

  const wrongRoot = createProviderHarness();
  t.after(() => wrongRoot.connection.close());
  await wrongRoot.connection.send(openInput({ config: sessionConfig("demo", "local-other-root") }));
  await waitForEvent(wrongRoot.events, (event) => event.type === "request.failed");
  assert.equal(wrongRoot.events.some((event) => event.type === "session.opened"), false);
  assert.equal(wrongRoot.calls.some((call) => call.method === "session.transcript"), false);
});

test("identical text in multiple rows binds clientMessageId only to the receipt's user row", async (t) => {
  const harness = createProviderHarness({ rows: [row(1, "user", "같은 말"), row(2, "assistant", "이전 응답")] });
  t.after(() => harness.connection.close());
  await openReady(harness);

  harness.state.rows.push(row(3, "user", "같은 말"), row(4, "assistant", "새 응답"));
  await harness.connection.send(promptInput("같은 말", "cm-same-text"));
  await waitForEvent(
    harness.events,
    (event) => event.type === "session.turn" && event.state === "completed",
  );

  const promptResultIndex = harness.events.findIndex(
    (event) => event.type === "session.prompt_result" && event.clientMessageId === "cm-same-text",
  );
  const row3Index = harness.events.findIndex(
    (event) => event.type === "timeline.item" && event.item.id === `hermes:${rootId}:3`,
  );
  assert.equal(promptResultIndex !== -1 && promptResultIndex < row3Index, true);
  const firstRow = harness.events.find(
    (event) => event.type === "timeline.item" && event.item.id === `hermes:${rootId}:1`,
  );
  const receiptRow = harness.events.find(
    (event) => event.type === "timeline.item" && event.item.id === `hermes:${rootId}:3`,
  );
  assert.equal(firstRow.item.clientMessageId, undefined);
  assert.equal(receiptRow.item.clientMessageId, "cm-same-text");
  assert.equal(harness.state.submitCalls, 1);
  const receiptParams = harness.calls.filter((call) => call.method === "prompt.receipt").map((call) => call.params);
  assert.equal(receiptParams.length > 0, true);
  assert.equal(receiptParams.every((params) => params.include_result === true), true);
});

test("a terminal receipt is not attributed to a rotated canonical tip", async (t) => {
  const harness = createProviderHarness({ onReceipt: (state) => { state.tipId = "local-tip-2"; } });
  t.after(() => harness.connection.close());
  await openReady(harness);
  await harness.connection.send(promptInput("hello", "cm-rotated-receipt"));
  const terminal = await waitForEvent(
    harness.events,
    (event) => event.type === "session.turn" && event.state !== "started",
  );
  assert.equal(terminal.state, "failed");
  assert.match(terminal.error.message, /확인할 수 없습니다/);
  assert.equal(harness.state.receiptCalls, 1);
  await harness.connection.send(promptInput("hello", "cm-rotated-receipt"));
  await waitForEvent(harness.events, (event) => event.type === "session.prompt_result" && event.result.type === "failed");
  assert.equal(harness.state.submitCalls, 1);
});

test("same-root tip rotation resets the cursor but stable row IDs are not duplicated", async (t) => {
  const harness = createProviderHarness({ rows: [row(1, "user", "rotation 전")] });
  t.after(() => harness.connection.close());
  await openReady(harness);

  harness.state.tipId = "local-tip-2";
  harness.state.rows = [row(1, "user", "rotation 전"), row(2, "assistant", "rotation 후")];
  await waitForCondition(() =>
    harness.events.some((event) => event.type === "timeline.item" && event.item.id === `hermes:${rootId}:2`),
  );

  const firstRows = harness.events.filter(
    (event) => event.type === "timeline.item" && event.item.id === `hermes:${rootId}:1`,
  );
  const secondRows = harness.events.filter(
    (event) => event.type === "timeline.item" && event.item.id === `hermes:${rootId}:2`,
  );
  assert.equal(firstRows.length, 1);
  assert.equal(secondRows.length, 1);
});

test("lost submit acknowledgement is unknown and the same clientMessageId is never resubmitted", async (t) => {
  const harness = createProviderHarness({ submitError: new Error("ack lost") });
  t.after(() => harness.connection.close());
  await openReady(harness);

  const input = promptInput("재전송 금지", "cm-lost-ack");
  await harness.connection.send(input);
  await waitForEvent(
    harness.events,
    (event) => event.type === "session.prompt_result" && event.result.type === "failed",
  );
  assert.equal(harness.state.submitCalls, 1);

  await harness.connection.send(input);
  await waitForCondition(
    () =>
      harness.events.filter(
        (event) => event.type === "session.prompt_result" && event.clientMessageId === "cm-lost-ack",
      ).length === 2,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(harness.state.submitCalls, 1);
  assert.equal(harness.calls.filter((call) => call.method === "prompt.submit").length, 1);
});

test("session close is local-only and never asks Hermes to end or interrupt the shared chat", async (t) => {
  const harness = createProviderHarness();
  t.after(() => harness.connection.close());
  await openReady(harness);

  await harness.connection.send({ type: "session.close", requestId: "close-1", sessionId: "provider-session-1" });
  await waitForEvent(
    harness.events,
    (event) => event.type === "request.completed" && event.requestId === "close-1",
  );
  const closedIndex = harness.events.findIndex((event) => event.type === "session.closed");
  const completedIndex = harness.events.findIndex(
    (event) => event.type === "request.completed" && event.requestId === "close-1",
  );
  assert.equal(closedIndex !== -1 && closedIndex < completedIndex, true);
  const forbidden = harness.calls.filter((call) =>
    ["session.end", "session.interrupt", "prompt.cancel"].includes(call.method),
  );
  assert.deepEqual(forbidden, []);
});

function nativeGateway(existing = true) {
  const state = { created: false, createCalls: 0 };
  const rpc = async (method, _params) => {
    if (method === "session.list") {
      return {
        sessions: existing || state.created
          ? [{ root_title: "Bot Chat", source: "local", id: rootId, resolved_id: tipId }]
          : [],
      };
    }
    if (method === "session.create") {
      state.createCalls += 1;
      state.created = true;
      return { session_id: tipId, subscription_id: "created-subscription" };
    }
    if (method === "session.detach") return { detached: true };
    throw new Error(`unexpected native gateway method: ${method}`);
  };
  return { state, withGateway: async (_profile, run) => await run(rpc) };
}

function pluginPersistence(profile, root) {
  return {
    provider: "hermes-bot-chat",
    metadata: {
      pluginProviderPersistence: { version: 1, data: { profile, rootId: root } },
    },
  };
}

function createPaseoMock(initialSnapshots = []) {
  const calls = {
    refresh: [],
    metadataUpdates: [],
    workspaceList: 0,
    workspaceCreate: [],
    imports: [],
  };
  const control = { failNextMetadataUpdate: false };
  const snapshots = Array.isArray(initialSnapshots) ? initialSnapshots : initialSnapshots ? [initialSnapshots] : [];
  const agents = snapshots.map((snapshot, index) => ({
    agent: { id: snapshot.id ?? `existing-agent-${index + 1}`, ...snapshot },
    project: null,
  }));
  const workspace = { id: "workspace-1" };
  const paseo = {
    agents: {
      list: async () => ({ entries: agents, pageInfo: { hasMore: false } }),
      ref(agentId) {
        return {
          refresh: async () => {
            calls.refresh.push(agentId);
            const entry = agents.find((candidate) => candidate.agent.id === agentId);
            return entry ? { agent: entry.agent, project: null } : null;
          },
          setMetadata: async (patch) => {
            calls.metadataUpdates.push({ agentId, patch });
            if (control.failNextMetadataUpdate) {
              control.failNextMetadataUpdate = false;
              throw new Error("metadata write failed");
            }
            let entry = agents.find((candidate) => candidate.agent.id === agentId);
            if (!entry) {
              entry = {
                agent: { id: agentId, provider: "hermes-bot-chat", metadata: {}, archivedAt: null },
                project: null,
              };
              agents.push(entry);
            }
            entry.agent.metadata = { ...(entry.agent.metadata ?? {}), ...patch };
          },
        };
      },
    },
    workspaces: {
      list: async () => {
        calls.workspaceList += 1;
        return { entries: [] };
      },
      create: async (options) => {
        calls.workspaceCreate.push(options);
        return workspace;
      },
      ref: () => workspace,
    },
  };
  const importer = async (input) => {
    calls.imports.push(input);
    const agentId = `imported-agent-${calls.imports.length}`;
    agents.push({
      agent: {
        id: agentId,
        provider: "hermes-bot-chat",
        metadata: {},
        labels: { "paseo-hermes-bot-mode.binding": input.binding },
        persistence: pluginPersistence(input.profile, input.rootId),
        archivedAt: null,
      },
      project: null,
    });
    return agentId;
  };
  return { paseo, calls, control, importer };
}

async function withTempPaseoHome(fn) {
  const previous = process.env.PASEO_HOME;
  const home = await mkdtemp(join(tmpdir(), "paseo-native-bot-test-"));
  process.env.PASEO_HOME = home;
  try {
    await fn(home);
  } finally {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
}

test("native open reuses the matching bound agent and never imports a duplicate", async () => {
  await withTempPaseoHome(async () => {
    const gateway = nativeGateway(true);
    const binding = `demo:${rootId}`;
    const existingSnapshot = {
      provider: "hermes-bot-chat",
      metadata: { "paseo-hermes-bot-mode.binding": binding },
      persistence: pluginPersistence("demo", rootId),
      archivedAt: null,
    };
    const { paseo, calls, importer } = createPaseoMock(existingSnapshot);

    const first = await openNativeBot(paseo, "demo", false, gateway.withGateway, importer);
    const second = await openNativeBot(paseo, "demo", false, gateway.withGateway, importer);
    assert.equal(first.status, "ready");
    assert.deepEqual(second, first);
    assert.equal(first.agentId, "existing-agent-1");
    assert.equal(calls.workspaceList, 0);
    assert.equal(calls.workspaceCreate.length, 0);
    assert.equal(calls.imports.length, 0);
  });
});

test("native open creates one background workspace agent with binding metadata and no initial prompt", async () => {
  await withTempPaseoHome(async (home) => {
    const gateway = nativeGateway(true);
    const { paseo, calls, importer } = createPaseoMock(null);

    const result = await openNativeBot(paseo, "demo", false, gateway.withGateway, importer);
    assert.equal(result.status, "ready");
    assert.equal(calls.workspaceCreate.length, 1);
    assert.equal(calls.workspaceCreate[0].background, true);
    assert.equal(
      calls.workspaceCreate[0].source.path.startsWith(join(home, "plugin-data", "paseo-hermes-bot-mode", "bots", "demo")),
      true,
    );
    assert.equal(calls.imports.length, 1);
    const imported = calls.imports[0];
    assert.equal(imported.profile, "demo");
    assert.equal(imported.rootId, rootId);
    assert.equal(imported.binding, `demo:${rootId}`);
    assert.equal(imported.workspaceId, "workspace-1");
    assert.equal(result.agentId, "imported-agent-1");
    assert.deepEqual(calls.metadataUpdates, [
      { agentId: result.agentId, patch: { "paseo-hermes-bot-mode.binding": `demo:${rootId}` } },
    ]);
  });
});

test("native open distinguishes missing and creates the canonical chat only after explicit start", async () => {
  await withTempPaseoHome(async () => {
    const gateway = nativeGateway(false);
    const { paseo, calls, importer } = createPaseoMock(null);

    const missing = await openNativeBot(paseo, "demo", false, gateway.withGateway, importer);
    assert.deepEqual(missing, { status: "missing" });
    assert.equal(gateway.state.createCalls, 0);
    assert.equal(calls.imports.length, 0);

    const started = await openNativeBot(paseo, "demo", true, gateway.withGateway, importer);
    assert.equal(started.status, "ready");
    assert.equal(gateway.state.createCalls, 1);
    assert.equal(calls.imports.length, 1);
  });
});

test("session.list returns no importable sessions when PASEO_HOME is not an absolute path", async (t) => {
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = "relative-paseo-home";
  t.after(() => {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
  });
  const harness = createProviderHarness({ rows: [row(1, "user", "seed 질문")] });
  t.after(() => harness.connection.close());

  await harness.connection.send({ type: "sessions", requestId: "sessions-no-home", query: "demo", limit: 5 });
  const event = await waitForEvent(
    harness.events,
    (candidate) => candidate.type === "sessions" && candidate.requestId === "sessions-no-home",
  );

  assert.deepEqual(event.sessions, []);
  assert.equal(harness.calls.some((call) => call.method === "session.list"), false);
});

test("same-daemon assertion accepts only the expected connected server id", () => {
  assert.equal(assertSameDaemon("server-1", "server-1"), undefined);
  assert.throws(() => assertSameDaemon("server-1", "server-2"), /신원을 확인할 수 없습니다/);
  assert.throws(() => assertSameDaemon("server-1", undefined), /신원을 확인할 수 없습니다/);
});

test("import discovery rejects a candidate whose canonical root changed before import", () => {
  const input = {
    profile: "demo",
    binding: `demo:${rootId}`,
    cwd: "/tmp/bots/demo",
    canonicalCwd: "/private/tmp/bots/demo",
  };
  const changed = selectImportableSession([
    {
      providerId: "hermes-bot-chat",
      title: "Demo",
      cwd: input.cwd,
      lastPromptPreview: "demo:local-root-2",
      providerHandleId: "handle-b",
    },
  ], input);
  assert.equal(changed, undefined);
  const exact = selectImportableSession([
    {
      providerId: "hermes-bot-chat",
      title: "Demo",
      cwd: input.cwd,
      lastPromptPreview: `demo:${rootId}`,
      providerHandleId: "handle-a",
    },
  ], input);
  assert.equal(exact?.providerHandleId, "handle-a");
});

test("native open does not trust binding metadata without matching provider persistence", async () => {
  await withTempPaseoHome(async () => {
    const gateway = nativeGateway(true);
    const binding = `demo:${rootId}`;
    const wrongSnapshot = {
      provider: "hermes-bot-chat",
      metadata: { "paseo-hermes-bot-mode.binding": binding },
      persistence: pluginPersistence("demo", "local-other-root"),
      archivedAt: null,
    };
    const { paseo, calls, importer } = createPaseoMock(wrongSnapshot);
    const result = await openNativeBot(paseo, "demo", false, gateway.withGateway, importer);
    assert.equal(result.status, "ready");
    assert.equal(result.agentId, "imported-agent-1");
    assert.equal(calls.imports.length, 1);
  });
});

test("metadata update failure after import still reopens through atomic labels and exact persistence", async () => {
  await withTempPaseoHome(async () => {
    const gateway = nativeGateway(true);
    const { paseo, calls, control, importer } = createPaseoMock(null);
    control.failNextMetadataUpdate = true;
    const first = await openNativeBot(paseo, "demo", false, gateway.withGateway, importer);
    assert.equal(first.status, "ready");
    const second = await openNativeBot(paseo, "demo", false, gateway.withGateway, importer);
    assert.deepEqual(second, first);
    assert.equal(calls.imports.length, 1);
  });
});

test("native open verifies the allowlist before any gateway or Paseo work", async () => {
  await withTempPaseoHome(async () => {
    let gatewayCalls = 0;
    const withGateway = async () => {
      gatewayCalls += 1;
      throw new Error("must not attach");
    };
    const { paseo, calls } = createPaseoMock(null);
    assert.throws(() => openNativeBot(paseo, "notallowed", false, withGateway), /허용된 Hermes Bot 프로필/);
    assert.equal(gatewayCalls, 0);
    assert.equal(calls.refresh.length, 0);
  });
});
