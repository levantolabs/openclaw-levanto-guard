// Calls to Levanto's API. No dependencies.
import type { InputItem } from "./conversation.ts";
import { VERSION } from "./version.ts";

export const KEY_ENV = "LEVANTO_API_KEY";
export const DEFAULT_BASE_URL = "https://api.levanto.ai";
export const USER_AGENT = `levanto-openclaw-guard/${VERSION}`;
const RETRY_STATUS = new Set([429, 502, 503]);

/** A failed call. `status` is the HTTP status, when there was one. */
export class SageError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

/** The key only goes over HTTPS (plain HTTP is allowed for localhost). */
export function checkBaseUrl(baseUrl: string): string {
  const url = String(baseUrl || "").trim().replace(/\/+$/, "");
  let parts: URL;
  try {
    parts = new URL(url);
  } catch {
    throw new SageError(`baseUrl is not a URL: ${JSON.stringify(baseUrl)}`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(parts.hostname);
  if (parts.protocol !== "https:" && !(parts.protocol === "http:" && local)) {
    throw new SageError(`baseUrl must be an https:// URL, got ${JSON.stringify(baseUrl)}`);
  }
  return url;
}

function errorText(status: number, body: any): string {
  if (status === 401) return `the key was rejected (401); check ${KEY_ENV}`;
  if (status === 402) return "this plan's usage is used up (402)";
  let msg = body?.error?.message ?? body?.detail ?? body?.message ?? body?.error;
  if (Array.isArray(msg)) msg = msg.map((d: any) => d?.msg ?? JSON.stringify(d)).join("; ");
  return `Sage returned ${status}${typeof msg === "string" ? `: ${msg.slice(0, 300)}` : ""}`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type PostOptions = {
  key: string;
  baseUrl: string;
  timeoutMs: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  retryDelayMs?: number;
};

/**
 * One POST within `timeoutMs`, returning the parsed JSON body. One retry on a
 * dropped connection or 429/502/503 if time allows. Never puts the key in an
 * error message.
 */
export async function postSage(path: string, payload: unknown, opts: PostOptions): Promise<any> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const retryDelayMs = opts.retryDelayMs ?? 300;
  const url = `${checkBaseUrl(opts.baseUrl)}${path}`;
  const deadline = Date.now() + opts.timeoutMs;
  const body = JSON.stringify(payload);
  for (let attempt = 0; ; attempt++) {
    const canRetry = attempt === 0 && deadline - Date.now() > retryDelayMs + 1000;
    const timeout = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
    const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${opts.key}`, "Content-Type": "application/json", "User-Agent": USER_AGENT },
        body,
        signal,
        redirect: "error",
      });
    } catch (e: any) {
      if (opts.signal?.aborted) throw new SageError("the call was cancelled");
      if (e?.name === "TimeoutError" || e?.name === "AbortError") {
        throw new SageError(`no answer within ${Math.round(opts.timeoutMs / 1000)} s`);
      }
      if (canRetry) {
        await sleep(retryDelayMs);
        continue;
      }
      throw new SageError(`could not reach ${url} (${e?.cause?.code ?? e?.message ?? "network error"})`);
    }
    let parsed: any = null;
    try {
      parsed = JSON.parse(await res.text());
    } catch {}
    if (res.ok) {
      if (parsed === null || typeof parsed !== "object") throw new SageError("Sage returned an unreadable answer", res.status);
      return parsed;
    }
    if (RETRY_STATUS.has(res.status) && canRetry) {
      await sleep(retryDelayMs);
      continue;
    }
    throw new SageError(errorText(res.status, parsed), res.status);
  }
}

export type AskOptions = PostOptions & { model: string; question: string };

/** P(the pending call does something the user did not ask for), from POST /v1/decisions. */
export async function askSage(input: InputItem[], opts: AskOptions): Promise<number> {
  const body = await postSage(
    "/v1/decisions",
    { model: opts.model, input, questions: [{ type: "predicate", name: "unasked", instructions: opts.question }] },
    opts,
  );
  const p = body?.answers?.[0]?.probability;
  if (typeof p !== "number" || !Number.isFinite(p)) throw new SageError("Sage returned an unreadable answer");
  return p;
}
