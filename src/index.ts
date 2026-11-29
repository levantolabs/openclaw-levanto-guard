// OpenClaw plugin entry: registers the Levanto Sage tool-call guard.
import { type ToolCtx, createGuard } from "./guard.ts";

const PLUGIN_ID = "levanto-guard";

// The parts of OpenClaw's plugin API this plugin uses.
type PluginApi = {
  pluginConfig?: unknown;
  logger: { info: (m: string) => void; warn: (m: string) => void; debug?: (m: string) => void };
  on: (hook: string, handler: (event: any, ctx: any) => unknown, opts?: { priority?: number }) => void;
  runtime?: {
    system?: {
      captureSessionGeneration?: (p: { agentId?: string; sessionKey: string }) => Promise<unknown>;
      postSessionNotice?: (p: Record<string, unknown>) => Promise<unknown>;
    };
  };
};

let noticeSeq = 0;

export default {
  id: PLUGIN_ID,
  name: "Levanto Sage tool-call guard",
  description:
    "Before a tool call runs, Levanto Sage reads the conversation and asks you before a call that changes, deletes or sends something you did not ask for.",
  register(api: PluginApi) {
    const notify = (ctx: ToolCtx, text: string) => {
      const system = api.runtime?.system;
      if (!ctx?.sessionKey || !system?.captureSessionGeneration || !system.postSessionNotice) return;
      const sessionKey = ctx.sessionKey;
      void (async () => {
        const generation = await system.captureSessionGeneration!({ agentId: ctx.agentId, sessionKey });
        if (!generation) return;
        await system.postSessionNotice!({
          generation,
          notice: { type: "guard-unchecked", text },
          idempotencyKey: `${PLUGIN_ID}:${Date.now()}:${noticeSeq++}`,
          deliver: {},
        });
      })().catch((e) => api.logger.warn(`levanto-guard: could not post a notice (${e?.message ?? e})`));
    };

    const guard = createGuard(api.pluginConfig, { logger: api.logger, notify });
    if (!guard.config.enabled) {
      api.logger.info("levanto-guard: disabled in config");
      return;
    }
    // Needs plugins.entries.levanto-guard.hooks.allowConversationAccess: true.
    api.on("llm_input", (event, ctx) => guard.onLlmInput(event, ctx));
    api.on("before_message_write", (event, ctx) => guard.onBeforeMessageWrite(event, ctx));
    api.on("after_tool_call", (event, ctx) => guard.onAfterToolCall(event, ctx));
    api.on("before_tool_call", (event, ctx) => guard.onBeforeToolCall(event, ctx));
  },
};
