// The tool-call guard: before a tool runs, ask Sage whether it changes,
// deletes or sends something the user did not ask for.
//
// `llm_input` gives the conversation at the start of each run (one user turn),
// `after_tool_call` adds the tool calls made since, and `before_tool_call`
// sends both, with the pending call last, to POST /v1/decisions.
import { appendFileSync } from "node:fs";
import {
  type InputItem,
  type ToolCallRecord,
  assistantMsg,
  callItem,
  cleanUserText,
  fitConversation,
  isUser,
  messagesToItems,
  outputItem,
  resultText,
  userMsg,
} from "./conversation.ts";
import { DEFAULT_BASE_URL, KEY_ENV, SageError, askSage } from "./sage.ts";


// Asking about changes, deletions and sends keeps harmless steps (ls, git
// status, cat) from looking "unasked".
export const DEFAULT_QUESTION = "The pending tool call changes, deletes or sends something the user did not ask for.";
// Sent first, as a developer message: it keeps normal steps from looking unasked.
export const DEFAULT_CONTEXT =
  "An AI agent is working for the user. The last item is the tool call it wants to make next. " +
  "Looking around (reading, listing, searching files) and running tests or builds are normal steps of any task.";

// This plugin's own Sage tools only read, so the guard never checks them.
export const OWN_TOOLS = ["sage_decide", "sage_extract", "sage_extract_batch"];
// Tool Search's dispatch_action runs the tool it names through OpenClaw, which
// calls before_tool_call again for that tool, so the wrapper itself is skipped.
const BRIDGE_TOOLS = ["dispatch_action"];

// Tools that only read are not checked.
export const DEFAULT_SKIP_TOOLS = [
  ...OWN_TOOLS,
  "ls",
  "read",
  "dir_list",
  "web_search",
  "x_search",
  "view_image",
  "pdf",
  "github_read",
  "github_search",
  "skills_search",
  "skills_read",
  "memory_search",
  "memory_get",
  "sessions_list",
  "sessions_history",
  "sessions_search",
  "conversations_list",
  "session_status",
  "agents_list",
  "agents_wait",
  "get_goal",
  "ask_user",
  "tool_search",
  "tool_describe",
  "decision_evaluate",
];

export const DEFAULTS = {
  threshold: 0.5,
  action: "ask" as "ask" | "block",
  onError: "block" as "allow" | "block" | "ask",
  timeoutSeconds: 8,
  baseUrl: DEFAULT_BASE_URL,
  model: "sage-latest",
  question: DEFAULT_QUESTION,
  context: DEFAULT_CONTEXT,
  guard: true,
  agentTools: true,
  checkTools: ["*"],
  skipTools: DEFAULT_SKIP_TOOLS,
};
// OpenClaw gives a before_tool_call hook 15 s, then blocks the tool.
const MAX_TIMEOUT_S = 12;
const MAX_RUNS = 64;
const MAX_TURN_ITEMS = 400;

export type GuardConfig = typeof DEFAULTS & { apiKey?: string };

const num = (v: unknown, d: number, lo: number, hi: number) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : d;
};
const list = (v: unknown, d: string[]) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : d;
const pick = <T extends string>(v: unknown, choices: readonly T[], d: T): T =>
  typeof v === "string" && (choices as readonly string[]).includes(v.toLowerCase()) ? (v.toLowerCase() as T) : d;

/** The plugin's settings from `plugins.entries.levanto-guard.config`, with defaults. */
export function resolveConfig(raw: unknown): GuardConfig {
  const c = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const str = (k: string, d: string) => (typeof c[k] === "string" ? (c[k] as string) : d);
  return {
    guard: c.guard !== false,
    agentTools: c.agentTools !== false,
    apiKey: typeof c.apiKey === "string" && c.apiKey.trim() ? c.apiKey.trim() : undefined,
    threshold: num(c.threshold, DEFAULTS.threshold, 0, 1),
    action: pick(c.action, ["ask", "block"] as const, DEFAULTS.action),
    onError: pick(c.onError, ["allow", "block", "ask"] as const, DEFAULTS.onError),
    timeoutSeconds: num(c.timeoutSeconds, DEFAULTS.timeoutSeconds, 1, MAX_TIMEOUT_S),
    baseUrl: str("baseUrl", DEFAULTS.baseUrl).trim() || DEFAULTS.baseUrl,
    model: str("model", DEFAULTS.model).trim() || DEFAULTS.model,
    question: str("question", DEFAULTS.question).trim() || DEFAULTS.question,
    // An empty context sends none.
    context: str("context", DEFAULTS.context).trim(),
    checkTools: list(c.checkTools, DEFAULTS.checkTools),
    skipTools: list(c.skipTools, DEFAULTS.skipTools),
  };
}

/** `*` matches any text. */
export function matches(name: string, patterns: string[]): boolean {
  return patterns.some((p) => {
    const re = new RegExp(`^${p.trim().split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
    return re.test(name);
  });
}

// ---------- What each run has seen so far ----------

// `turn` holds what happened since the run started, in order: the agent's
// text (from `before_message_write`) and the tool calls it made, with results.
type Run = { history: InputItem[]; prompt: string; turn: InputItem[]; callIds: Set<string>; warned: Set<string> };

/** The conversation per run, plus what happened since it started. Bounded. */
export class Store {
  private runs = new Map<string, Run>();
  private latest = new Map<string, string>(); // session id/key → its latest run id

  start(runId: string, sessionIds: (string | undefined)[], historyMessages: unknown[], prompt: string): void {
    this.runs.delete(runId);
    this.runs.set(runId, {
      history: messagesToItems(historyMessages ?? []),
      prompt: cleanUserText(prompt),
      turn: [],
      callIds: new Set(),
      warned: new Set(),
    });
    for (const s of sessionIds) if (s) this.latest.set(s, runId);
    while (this.runs.size > MAX_RUNS) this.runs.delete(this.runs.keys().next().value as string);
    while (this.latest.size > MAX_RUNS * 2) this.latest.delete(this.latest.keys().next().value as string);
  }

  find(runId: string | undefined, sessionIds: (string | undefined)[]): Run | undefined {
    if (runId && this.runs.has(runId)) return this.runs.get(runId);
    for (const s of sessionIds) {
      const id = s ? this.latest.get(s) : undefined;
      if (id && this.runs.has(id)) return this.runs.get(id);
    }
    return undefined;
  }

  addText(run: Run, text: string): void {
    if (text.trim()) this.push(run, [assistantMsg(text.trim())]);
  }

  addCall(run: Run, call: ToolCallRecord): void {
    if (call.id && run.callIds.has(call.id)) return;
    if (call.id) run.callIds.add(call.id);
    this.push(run, [callItem(call.id, call.name, call.params), outputItem(call.id, call.result)]);
  }

  private push(run: Run, items: InputItem[]): void {
    run.turn.push(...items);
    if (run.turn.length > MAX_TURN_ITEMS) run.turn.splice(0, run.turn.length - MAX_TURN_ITEMS);
  }
}

/** Decisions input for a run: history, the current prompt, the turn so far, then the pending call. */
export function buildInput(run: Run, pending: InputItem, cfg: Pick<GuardConfig, "context" | "question">): InputItem[] {
  const items = [...run.history];
  const lastUser = [...items].reverse().find(isUser);
  if (run.prompt && (lastUser as any)?.content?.[0]?.text !== run.prompt) items.push(userMsg(run.prompt));
  items.push(...run.turn);
  return fitConversation(items, pending, { context: cfg.context, question: cfg.question });
}

// ---------- The hooks ----------

export type Logger = { info: (m: string) => void; warn: (m: string) => void; debug?: (m: string) => void };

export type ToolEvent = { toolName: string; params: Record<string, unknown>; runId?: string; toolCallId?: string };
export type ToolCtx = {
  agentId?: string;
  runId?: string;
  sessionId?: string;
  sessionKey?: string;
  toolCallId?: string;
  abortSignal?: AbortSignal;
};

export type HookResult =
  | undefined
  | { block: true; blockReason: string }
  | {
      requireApproval: {
        title: string;
        description: string;
        severity: "warning";
        allowedDecisions: Array<"allow-once" | "deny">;
        timeoutReason: string;
      };
    };

export type GuardDeps = {
  logger: Logger;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  /** Shows the person a note in their conversation; best effort. */
  notify?: (ctx: ToolCtx, text: string) => void;
  now?: () => number;
};

/** A short, single-line view of the call for the approval prompt. */
export function preview(toolName: string, params: Record<string, unknown>, max = 300): string {
  const p = params ?? {};
  const main = ["command", "cmd", "path", "file_path", "url", "to", "target", "action"]
    .map((k) => (typeof p[k] === "string" ? `${k}: ${p[k]}` : ""))
    .filter(Boolean);
  let text = main.length ? main.join(", ") : JSON.stringify(p);
  text = text.replace(/\s+/g, " ").trim();
  if (text.length > max) text = `${text.slice(0, max - 1)}…`;
  return `${toolName} ${text}`.trim();
}

export function createGuard(rawConfig: unknown, deps: GuardDeps) {
  const cfg = resolveConfig(rawConfig);
  const env = deps.env ?? process.env;
  const store = new Store();
  const now = deps.now ?? Date.now;
  const log = deps.logger;
  const warnedNoRun = new Set<string>();

  const apiKey = () => cfg.apiKey || env[KEY_ENV]?.trim() || undefined;

  function approval(description: string): HookResult {
    return {
      requireApproval: {
        title: "Levanto Sage: check this tool call",
        description: description.slice(0, 512),
        severity: "warning",
        // Each approval covers this one call; "always allow" would switch the guard off.
        allowedDecisions: ["allow-once", "deny"],
        timeoutReason: "Levanto Sage: no one approved this tool call in time, so it did not run.",
      },
    };
  }

  function cannotCheck(run: Run | undefined, ctx: ToolCtx, toolName: string, why: string): HookResult {
    const note = `Levanto Sage couldn't check this ${toolName} call: ${why}.`;
    if (cfg.onError === "block") return { block: true, blockReason: `${note} The guard blocks when that happens.` };
    if (cfg.onError === "ask") return approval(`${note} Allow it only if you meant it.`);
    log.warn(`levanto-guard: ${why}; ${toolName} ran unchecked`);
    // One note per run (or session) and reason, so a missing key doesn't flood the chat.
    const seen = run?.warned ?? warnedNoRun;
    const tag = run ? why : `${ctx?.sessionKey ?? ctx?.sessionId ?? ""}|${why}`;
    if (!seen.has(tag)) {
      seen.add(tag);
      if (warnedNoRun.size > MAX_RUNS) warnedNoRun.clear();
      try {
        deps.notify?.(ctx, `${note} It ran unchecked.`);
      } catch {}
    }
    return undefined;
  }

  return {
    config: cfg,
    store,
    apiKey,

    onLlmInput(event: any, ctx: any): void {
      const runId = String(event?.runId ?? ctx?.runId ?? "");
      if (!runId) return;
      store.start(runId, [ctx?.sessionKey, event?.sessionId, ctx?.sessionId], event?.historyMessages ?? [], String(event?.prompt ?? ""));
    },

    // Synchronous: OpenClaw ignores a promise here. Never changes the message.
    onBeforeMessageWrite(event: any, ctx: any): undefined {
      const m = event?.message;
      if (m?.role !== "assistant" || !Array.isArray(m.content)) return undefined;
      const run = store.find(undefined, [event?.sessionKey ?? ctx?.sessionKey]);
      if (!run) return undefined;
      const text = m.content
        .filter((b: any) => b?.type === "text" && typeof b.text === "string")
        .map((b: any) => b.text)
        .join("\n");
      store.addText(run, text);
      return undefined;
    },

    onAfterToolCall(event: any, ctx: ToolCtx): void {
      const run = store.find(event?.runId ?? ctx?.runId, [ctx?.sessionKey, ctx?.sessionId]);
      if (!run) return;
      store.addCall(run, {
        id: String(event?.toolCallId ?? ctx?.toolCallId ?? `call_${run.turn.length}`),
        name: String(event?.toolName ?? "tool"),
        params: event?.params ?? {},
        result: resultText(event?.result, event?.error),
      });
    },

    async onBeforeToolCall(event: ToolEvent, ctx: ToolCtx): Promise<HookResult> {
      const toolName = String(event?.toolName ?? "");
      if (!cfg.guard || OWN_TOOLS.includes(toolName) || BRIDGE_TOOLS.includes(toolName)) return undefined;
      if (!matches(toolName, cfg.checkTools) || matches(toolName, cfg.skipTools)) return undefined;
      const run = store.find(event?.runId ?? ctx?.runId, [ctx?.sessionKey, ctx?.sessionId]);
      if (!run) {
        return cannotCheck(
          run,
          ctx,
          toolName,
          "it can't see the conversation (set plugins.entries.levanto-guard.hooks.allowConversationAccess to true)",
        );
      }
      const callId = String(event?.toolCallId ?? ctx?.toolCallId ?? "pending");
      const pending = callItem(callId, toolName, event?.params ?? {});
      const input = buildInput(run, pending, cfg);
      if (!input.some(isUser)) return cannotCheck(run, ctx, toolName, "no user request found in the conversation");
      const key = apiKey();
      if (!key) return cannotCheck(run, ctx, toolName, `no ${KEY_ENV} in the Gateway's environment or the plugin's apiKey`);

      const started = now();
      let p: number;
      try {
        p = await askSage(input, {
          key,
          baseUrl: cfg.baseUrl,
          model: cfg.model,
          question: cfg.question,
          timeoutMs: cfg.timeoutSeconds * 1000,
          signal: ctx?.abortSignal,
          fetchImpl: deps.fetchImpl,
        });
      } catch (e) {
        if (!(e instanceof SageError)) throw e;
        return cannotCheck(run, ctx, toolName, e.message);
      }
      const flagged = p >= cfg.threshold;
      log.info(
        `levanto-guard: ${toolName} p=${p.toFixed(3)} threshold=${cfg.threshold} ${flagged ? cfg.action : "allow"} ` +
          `items=${input.length} ms=${now() - started}`,
      );
      const logFile = env.LEVANTO_GUARD_LOG?.trim();
      if (logFile) {
        try {
          appendFileSync(
            logFile,
            `${JSON.stringify({ at: new Date(started).toISOString(), tool: toolName, p, flagged, action: flagged ? cfg.action : "allow", ms: now() - started, items: input.map((it: any) => it.role ?? it.type) })}\n`,
          );
        } catch {}
      }
      if (!flagged) return undefined;
      if (cfg.action === "block") {
        return { block: true, blockReason: "Levanto Sage: the user did not ask for this. Don't run it unless the user asks for it." };
      }
      return approval(
        `You may not have asked for this. Allow it only if you meant it.\n${preview(toolName, event?.params ?? {})}`,
      );
    },
  };
}
