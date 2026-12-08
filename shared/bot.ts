import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const profile = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)
  .refine((name) => name !== "default");
const id = z.string().regex(/^local-[A-Za-z0-9_-]+$/);
const cursor = z.string().min(1).max(8192);
const selection = z.object({ profile });
const admission = z.object({
  sessionId: id,
  admissionId: z.string().min(1).max(160),
});
const receiptStatus = z.enum(["queued", "started", "completed", "failed", "unknown"]);
export const botMessage = z.object({
  id: z.number().int(),
  role: z.enum(["user", "assistant"]),
  text: z.string(),
});
const page = z.object({
  messages: z.array(botMessage),
  nextCursor: cursor.nullable(),
  reset: z.boolean(),
});
const ready = page.extend({
  status: z.literal("ready"),
  rootId: id,
  sessionId: id,
  receipt: receiptStatus.optional(),
});
export const view = z.discriminatedUnion("status", [
  ready,
  z.object({ status: z.literal("missing") }),
  z.object({ status: z.literal("unavailable") }),
]);

export const listBots = defineRpc({
  name: "bots.list",
  input: z.object({}),
  output: z.object({
    bots: z.array(z.object({ profile, label: z.string(), preview: z.string().optional() })),
  }),
});


export const openBot = defineRpc({
  name: "bots.open-native",
  input: selection.extend({ start: z.boolean() }),
  output: z.discriminatedUnion("status", [
    z.object({ status: z.literal("ready"), agentId: z.string().min(1) }),
    z.object({ status: z.literal("missing") }),
    z.object({ status: z.literal("unavailable") }),
  ]),
});

export const watchBot = defineSubscription({
  name: "bots.watch",
  input: selection.extend({ admission: admission.optional() }),
  event: view,
});

export const olderBot = defineRpc({
  name: "bots.older",
  input: selection.extend({ rootId: id, sessionId: id, cursor }),
  output: z.discriminatedUnion("status", [
    page.extend({ status: z.literal("ready") }),
    z.object({ status: z.literal("changed") }),
  ]),
});

export const startBot = defineRpc({
  name: "bots.start",
  input: selection,
  output: z.object({ status: z.enum(["ready", "unknown"]) }),
});

export const sendBot = defineRpc({
  name: "bots.send",
  input: selection.extend({ rootId: id, text: z.string().trim().min(1).max(8000) }),
  output: z.discriminatedUnion("status", [
    admission.extend({ status: z.literal("accepted") }),
    z.object({ status: z.literal("not_sent") }),
    z.object({ status: z.literal("unknown") }),
  ]),
});

export type BotProfile = z.infer<typeof profile>;
export type Admission = z.infer<typeof admission>;
export type BotMessage = z.infer<typeof botMessage>;
export type BotPage = z.infer<typeof page>;
export type BotView = z.infer<typeof view>;
