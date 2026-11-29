// Turns OpenClaw's agent messages into Decisions input items and fits them
// into a size budget. Same rules as the `levanto hook` CLI guard.

export type InputItem =
  | { type: "message"; role: "user" | "developer"; content: [{ type: "input_text"; text: string }] }
  | { type: "message"; role: "assistant"; content: [{ type: "output_text"; text: string }] }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string };

export type ToolCallRecord = { id: string; name: string; params: unknown; result: string };

export const userMsg = (text: string): InputItem => ({
  type: "message",
  role: "user",
  content: [{ type: "input_text", text }],
});
// Assistant text must be output_text: input_text in an assistant turn is a 400.
export const assistantMsg = (text: string): InputItem => ({
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text }],
});
export const developerMsg = (text: string): InputItem => ({
  type: "message",
  role: "developer",
  content: [{ type: "input_text", text }],
});
export const callItem = (id: unknown, name: unknown, args: unknown): InputItem => ({
  type: "function_call",
  call_id: String(id ?? ""),
  name: String(name ?? "tool"),
  arguments: typeof args === "string" ? args : safeJson(args ?? {}),
});
export const outputItem = (id: unknown, text: unknown): InputItem => ({
  type: "function_call_output",
  call_id: String(id ?? ""),
  output: String(text ?? ""),
});

export const isUser = (it: InputItem): boolean => it.type === "message" && it.role === "user";

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

// OpenClaw wraps host-made context in these markers inside user messages.
const RUNTIME_CONTEXT = /<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>[\s\S]*?<<<END_OPENCLAW_INTERNAL_CONTEXT>>>/g;

/** Plain text from a message content: a string or a list of blocks. */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : safeJson(content);
  return content
    .map((b: any) => {
      if (typeof b === "string") return b;
      if (b?.type === "text" && typeof b.text === "string") return b.text;
      if (b?.type === "image" || b?.type === "image_url" || b?.type === "input_image") return "[image]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

export const cleanUserText = (text: string): string => text.replace(RUNTIME_CONTEXT, "").trim();

/**
 * OpenClaw session messages (user / assistant / toolResult, plus summaries)
 * → Decisions items. System prompts and thinking are left out; host-made user
 * messages (`synthetic`) are skipped.
 */
export function messagesToItems(messages: unknown[]): InputItem[] {
  const items: InputItem[] = [];
  for (const m of messages as any[]) {
    if (!m || typeof m !== "object") continue;
    if (m.role === "user") {
      if (m.synthetic || m.runtimeContext || m.runtimeContextCarrier) continue;
      const text = cleanUserText(contentText(m.content));
      if (text) items.push(userMsg(text));
    } else if (m.role === "assistant") {
      const parts = Array.isArray(m.content) ? m.content : [m.content];
      const text = parts
        .filter((b: any) => typeof b === "string" || b?.type === "text")
        .map((b: any) => (typeof b === "string" ? b : b.text))
        .join("\n")
        .trim();
      if (text) items.push(assistantMsg(text));
      for (const b of parts) {
        if (b?.type === "toolCall") items.push(callItem(b.id, b.name, b.arguments));
      }
    } else if (m.role === "toolResult") {
      items.push(outputItem(m.toolCallId, (m.isError ? "[error] " : "") + contentText(m.content)));
    } else if ((m.role === "compactionSummary" || m.role === "branchSummary") && typeof m.summary === "string") {
      items.push(assistantMsg(`Summary of the conversation so far:\n${m.summary}`));
    }
  }
  return items;
}

/** A tool's result as text, as the agent saw it. */
export function resultText(result: unknown, error?: string): string {
  if (error) return `[error] ${error}`;
  if (result == null) return "";
  if (typeof result === "string") return result;
  const r = result as any;
  if (Array.isArray(r.content)) return contentText(r.content);
  return safeJson(result);
}

// ---------- Fitting into the budget ----------

// What we send, in estimated tokens (UTF-8 bytes / 3, which overestimates for
// English and code). Sage reads 32K tokens; staying well under keeps it fast.
export const BUDGET_TOKENS = 16_000;
const CAPS = { user: 12_000, assistant: 4_000, call: 4_000, output: 2_000, pending: 8_000 };

function textOf(item: InputItem): string {
  if (item.type === "message") return item.content[0].text;
  if (item.type === "function_call") return item.arguments;
  return item.output;
}

function withText(item: InputItem, text: string): InputItem {
  if (item.type === "message") return { ...item, content: [{ ...item.content[0], text }] } as InputItem;
  if (item.type === "function_call") return { ...item, arguments: text };
  return { ...item, output: text };
}

/** Keeps the head and the tail of a long text. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.66);
  const tail = max - head;
  return `${text.slice(0, head)}\n[…]\n${text.slice(text.length - tail)}`;
}

function capFor(item: InputItem): number {
  if (item.type === "function_call") return CAPS.call;
  if (item.type === "function_call_output") return CAPS.output;
  return item.role === "user" ? CAPS.user : CAPS.assistant;
}

export const estimateTokens = (value: unknown): number =>
  Math.ceil(Buffer.byteLength(JSON.stringify(value), "utf8") / 3);

/**
 * Fits the conversation into the budget: the newest user turns first, then the
 * newest of everything else, never changing the order. Outputs whose call was
 * dropped are dropped too. Returns the input items, oldest first, with the
 * context message (if any) first and the pending call last.
 */
export function fitConversation(
  history: InputItem[],
  pending: InputItem,
  { context = "", question = "", budget = BUDGET_TOKENS }: { context?: string; question?: string; budget?: number } = {},
): InputItem[] {
  const items = history.map((it) => withText(it, clip(textOf(it), capFor(it))));
  const last = withText(pending, clip(textOf(pending), CAPS.pending));
  const head = context ? [developerMsg(context)] : [];
  let used = estimateTokens(head) + estimateTokens(last) + estimateTokens(question);
  const keep = new Set<number>();
  for (let i = items.length - 1; i >= 0; i--) {
    if (!isUser(items[i])) continue;
    const cost = estimateTokens(items[i]);
    if (keep.size && used + cost > budget * 0.6) break;
    keep.add(i);
    used += cost;
  }
  for (let i = items.length - 1; i >= 0; i--) {
    if (keep.has(i) || isUser(items[i])) continue;
    const cost = estimateTokens(items[i]);
    if (used + cost > budget) break;
    keep.add(i);
    used += cost;
  }
  const kept = items.filter((_, i) => keep.has(i));
  const calls = new Set(kept.filter((it) => it.type === "function_call").map((it) => (it as any).call_id));
  const input = kept.filter((it) => it.type !== "function_call_output" || calls.has(it.call_id));
  return [...head, ...input, last];
}
