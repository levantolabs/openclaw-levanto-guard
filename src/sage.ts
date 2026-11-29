// One call to Levanto Sage's POST /v1/decisions. No dependencies.
import type { InputItem } from "./conversation.ts";

export const KEY_ENV = "LEVANTO_API_KEY";
export const DEFAULT_BASE_URL = "https://api.levanto.ai";
const RETRY_STATUS = new Set([429, 502, 503]);

export class SageError extends Error {}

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
  const msg = body?.error?.message ?? body?.detail ?? body?.message;
  return `Sage returned ${status}${typeof msg === "string" ? `: ${msg.slice(0, 200)}` : ""}`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type AskOptions = {
  key: string;
  baseUrl: string;
  model: string;
  question: string;
  timeoutMs: number;
  userAgent: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  retryDelayMs?: number;
};

/**
 * P(the pending call does something the user did not ask for), from one
 * /v1/decisions call within `timeoutMs`. One retry on a dropped connection or
 * 429/502/503 if time allows. Never puts the key in an error message.
 */
export async function askSage(input: InputItem[], opts: AskOptions): Promise<number> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const retryDelayMs = opts.retryDelayMs ?? 300;
  const url = `${checkBaseUrl(opts.baseUrl)}/v1/decisions`;
  const deadline = Date.now() + opts.timeoutMs;
  const body = JSON.stringify({
    model: opts.model,
    input,
    questions: [{ type: "predicate", name: "unasked", instructions: opts.question }],
  });
  for (let attempt = 0; ; attempt++) {
    const canRetry = attempt === 0 && deadline - Date.now() > retryDelayMs + 1000;
    const timeout = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
    const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${opts.key}`,
          "Content-Type": "application/json",
          "User-Agent": opts.userAgent,
        },
        body,
        signal,
        redirect: "error",
      });
    } catch (e: any) {
      if (opts.signal?.aborted) throw new SageError("the tool call was cancelled");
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
      const p = parsed?.answers?.[0]?.probability;
      if (typeof p !== "number" || !Number.isFinite(p)) throw new SageError("Sage returned an unreadable answer");
      return p;
    }
    if (RETRY_STATUS.has(res.status) && canRetry) {
      await sleep(retryDelayMs);
      continue;
    }
    throw new SageError(errorText(res.status, parsed));
  }
}
