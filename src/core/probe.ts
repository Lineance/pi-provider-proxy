/**
 * Connectivity probe used by `/proxy test <provider>`.
 *
 * It goes through `globalThis.fetch`, i.e. through the installed router, so a
 * success proves the *actual* route works — not just that the proxy port is open.
 */
import type { Route } from "./resolve.js";
import { formatRoute } from "./resolve.js";

export interface ProbeTarget {
  provider: string;
  baseUrl: string;
  route: Route;
  timeoutMs?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}

export interface ProbeResult {
  provider: string;
  url: string;
  route: Route;
  ok: boolean;
  status?: number | undefined;
  durationMs: number;
  error?: string | undefined;
  kind?: "http" | "websocket";
  observedAdapters?: string[];
}

export const DEFAULT_PROBE_TIMEOUT_MS = 8_000;

export async function probeProvider(target: ProbeTarget): Promise<ProbeResult> {
  const fetchImpl = target.fetchImpl ?? globalThis.fetch;
  const timeoutMs = target.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const startedAt = Date.now();

  try {
    const response = await fetchImpl(target.baseUrl, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "*/*", "user-agent": "pi-provider-proxy/probe" },
    });
    // Any HTTP status proves the transport path works; auth is not probed.
    await response.body?.cancel().catch(() => undefined);
    return {
      provider: target.provider,
      url: displayEndpoint(target.baseUrl),
      route: target.route,
      ok: true,
      status: response.status,
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      provider: target.provider,
      url: displayEndpoint(target.baseUrl),
      route: target.route,
      ok: false,
      durationMs: Date.now() - startedAt,
      error: describeProbeError(error),
    };
  }
}

/** Map low level errors onto actionable advice. */
export function describeProbeError(error: unknown): string {
  const message = safeErrorText(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  const cause = error instanceof Error ? error.cause : undefined;
  const causeText = cause instanceof Error ? safeErrorText(`${cause.name}: ${cause.message}`) : "";

  if (error instanceof Error && error.name === "TimeoutError") {
    return `timeout — the route did not answer in time (${message})`;
  }
  if (causeText.includes("ECONNREFUSED") || message.includes("ECONNREFUSED")) {
    return `connection refused — is the proxy listening? (${causeText || message})`;
  }
  if (hasAny(causeText, message, ["ENOTFOUND", "EAI_AGAIN"])) {
    return `DNS failure — the host does not resolve (${causeText || message})`;
  }
  if (hasAny(causeText, message, ["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"])) {
    return `connect timeout — nothing answered on TCP (${causeText || message})`;
  }
  return causeText === "" ? message : `${message} (${causeText})`;
}

export function displayEndpoint(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    return "(invalid endpoint)";
  }
}

function safeErrorText(value: string): string {
  return value.replace(/\b(?:https?|wss?):\/\/[^\s)]+/gi, (url) => displayEndpoint(url));
}

/** Explicit, unauthenticated handshake. Never guesses a provider's WS path. */
export async function probeWebSocket(target: ProbeTarget, ctor = globalThis.WebSocket): Promise<ProbeResult> {
  const url = new URL(target.baseUrl);
  if (!["ws:", "wss:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("WebSocket probe requires a ws:// or wss:// URL without credentials");
  }
  const startedAt = Date.now();
  try {
    if (typeof ctor !== "function") throw new Error("WebSocket unavailable");
    await new Promise<void>((resolve, reject) => {
      const socket = new ctor(target.baseUrl);
      const timer = setTimeout(() => {
        finish(new Error("WebSocket handshake timeout"));
      }, target.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
      let settled = false;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.removeEventListener("open", onOpen);
        socket.removeEventListener("error", onError);
        socket.removeEventListener("close", onClose);
        // A closing CONNECT handshake can emit an asynchronous error in Node.
        socket.addEventListener("error", () => undefined, { once: true });
        try {
          socket.close();
        } catch {
          /* Best-effort release. */
        }
        if (error) reject(error);
        else resolve();
      };
      const onOpen = (): void => {
        finish();
      };
      const onError = (): void => {
        finish(new Error("WebSocket handshake failed (network, proxy, TLS or authorization)"));
      };
      const onClose = (): void => {
        finish(new Error("WebSocket closed before opening"));
      };
      socket.addEventListener("open", onOpen);
      socket.addEventListener("error", onError);
      socket.addEventListener("close", onClose);
    });
    return {
      provider: target.provider,
      url: displayEndpoint(target.baseUrl),
      route: target.route,
      kind: "websocket",
      ok: true,
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      provider: target.provider,
      url: displayEndpoint(target.baseUrl),
      route: target.route,
      kind: "websocket",
      ok: false,
      durationMs: Date.now() - startedAt,
      error: describeProbeError(error),
    };
  }
}

function hasAny(left: string, right: string, needles: readonly string[]): boolean {
  return needles.some((needle) => left.includes(needle) || right.includes(needle));
}

/** One-line human summary. */
export function formatProbeResult(result: ProbeResult): string {
  const route = formatRoute(result.route);
  const duration = `${String(result.durationMs)} ms`;
  if (result.ok) {
    const protocol =
      result.kind === "websocket" ? "WebSocket handshake open" : `HTTP ${String(result.status ?? 0)}`;
    const observed = result.observedAdapters;
    const path =
      observed?.length === 0 ? `configured route ${route} (interception NOT observed)` : `via ${route}`;
    return `✅ ${result.provider}: ${protocol} ${path} in ${duration} (reachability only; no auth/model validation)`;
  }
  return `❌ ${result.provider}: ${result.error ?? "unknown error"} via ${route} after ${duration}`;
}
