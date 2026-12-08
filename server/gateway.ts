import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import type { Rpc } from "./chat";

const protocol = "hermes-gateway-v1";
const ticketPrefix = "hermes-gateway-ticket.";
const attachArgs = (profile: string) => ["--profile", profile, "gateway", "attach", "--json"];
const gatewayError = "Hermes Gateway에 연결할 수 없습니다.";
const rpcError = "Hermes Gateway 응답을 확인할 수 없습니다.";
const credentialPattern = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/;

export type NamedProfile = string;

function isGatewayProfileName(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value) && value !== "default";
}
type AttachTarget = { url: string; protocols: [string, string] };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function invalidAttach(): never {
  throw new Error(gatewayError);
}

function abortError() {
  const error = new Error("작업이 취소되었습니다.");
  error.name = "AbortError";
  return error;
}

function looksLikeNormalizedProfilePath(value: string, profile: NamedProfile) {
  return (
    value.startsWith("/") &&
    value.endsWith(`/profiles/${profile}`) &&
    !value.includes("//") &&
    !value.includes("/./") &&
    !value.includes("/../") &&
    !value.endsWith(`/profiles/${profile}/`)
  );
}

export function parseAttach(stdout: string, profile: NamedProfile): AttachTarget {
  if (!isGatewayProfileName(profile)) invalidAttach();

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    invalidAttach();
  }
  const record = asRecord(parsed);
  if (!record || record.state !== "ready" || record.protocol !== protocol) invalidAttach();

  const endpoint = asRecord(record.endpoint);
  const profileId = endpoint?.profile_id;
  if (typeof profileId !== "string" || !looksLikeNormalizedProfilePath(profileId, profile)) {
    invalidAttach();
  }

  const protocols = record.protocols;
  if (
    !Array.isArray(protocols) ||
    protocols.length !== 2 ||
    protocols[0] !== protocol ||
    typeof protocols[1] !== "string"
  ) {
    invalidAttach();
  }
  const offeredTicket = protocols[1];
  if (!offeredTicket.startsWith(ticketPrefix)) invalidAttach();
  const credential = offeredTicket.slice(ticketPrefix.length);
  if (!credentialPattern.test(credential)) invalidAttach();

  if (typeof record.url !== "string") invalidAttach();
  let target: URL;
  try {
    target = new URL(record.url);
  } catch {
    invalidAttach();
  }
  if (
    target.protocol !== "ws:" ||
    (target.hostname !== "127.0.0.1" && target.hostname !== "[::1]") ||
    target.pathname !== "/api/ws" ||
    target.username !== "" ||
    target.password !== "" ||
    target.search !== "" ||
    target.hash !== "" ||
    target.port === ""
  ) {
    invalidAttach();
  }

  return { url: target.href, protocols: [protocol, offeredTicket] };
}

function waitForSocket(socket: WebSocket, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (complete: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
      complete();
    };
    const fail = () => finish(() => reject(new Error(gatewayError)));
    const onOpen = () => finish(resolve);
    const onError = () => fail();
    const onClose = () => fail();
    timer = setTimeout(() => fail(), timeoutMs);

    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
    if (socket.readyState === WebSocket.OPEN) onOpen();
  });
}

type MessageSocket = {
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
};

function requestOnSocket(
  socket: WebSocket,
  id: number,
  method: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  const messageSocket = socket as unknown as MessageSocket;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (complete: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      messageSocket.removeEventListener("message", onMessage);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
      complete();
    };
    const fail = () => finish(() => reject(new Error(rpcError)));
    const onMessage = (event: { data: unknown }) => {
      if (typeof event.data !== "string") return;
      let frame: unknown;
      try {
        frame = JSON.parse(event.data);
      } catch {
        return;
      }
      const record = asRecord(frame);
      if (!record || record.id !== id) return;
      if (record.error !== undefined) {
        fail();
        return;
      }
      if (record.jsonrpc !== "2.0" || !Object.hasOwn(record, "result")) return;
      finish(() => resolve(record.result));
    };
    const onError = () => fail();
    const onClose = () => fail();
    timer = setTimeout(() => fail(), 5000);

    messageSocket.addEventListener("message", onMessage);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
    try {
      socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    } catch {
      fail();
    }
  });
}

function executablePath() {
  const override = process.env.PASEO_HERMES_EXECUTABLE;
  if (override !== undefined && override !== "") {
    if (!isAbsolute(override)) throw new Error("Hermes 실행 파일 경로를 확인할 수 없습니다.");
    return override;
  }
  return join(homedir(), ".local", "bin", "hermes");
}

export async function withExistingGateway<T>(
  profile: NamedProfile,
  run: (rpc: Rpc) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!isGatewayProfileName(profile)) throw new Error("지원하지 않는 Hermes 프로필입니다.");
  if (signal?.aborted) throw abortError();

  const executable = executablePath();
  let target: AttachTarget;
  try {
    const attached = await execCommand(executable, attachArgs(profile), { timeout: 7000, signal });
    target = parseAttach(attached.stdout, profile);
  } catch {
    if (signal?.aborted) throw abortError();
    throw new Error(gatewayError);
  }
  if (signal?.aborted) throw abortError();

  let socket: WebSocket;
  try {
    socket = new WebSocket(target.url, target.protocols);
  } catch {
    throw new Error(gatewayError);
  }
  const closeOnAbort = () => {
    try {
      socket.close();
    } catch {}
  };
  signal?.addEventListener("abort", closeOnAbort, { once: true });

  try {
    await waitForSocket(socket);
    if (signal?.aborted) throw abortError();
    if (socket.protocol !== protocol) throw new Error(gatewayError);

    let sequence = 0;
    let inFlight = false;
    const rpc: Rpc = async (method, params) => {
      if (inFlight) throw new Error(rpcError);
      inFlight = true;
      const id = ++sequence;
      try {
        return await requestOnSocket(socket, id, method, params);
      } finally {
        inFlight = false;
      }
    };
    return await run(rpc);
  } catch (error) {
    if (signal?.aborted) throw abortError();
    throw error;
  } finally {
    signal?.removeEventListener("abort", closeOnAbort);
    closeOnAbort();
  }
}
