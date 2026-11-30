// OpenClaw plugin entry: the Levanto Sage tool-call guard and Sage agent tools.
import { OWN_TOOLS, createGuard } from "./guard.js";
import { createSageTools } from "./tools.js";
const PLUGIN_ID = "levanto-guard";
let noticeSeq = 0;
export default {
    id: PLUGIN_ID,
    name: "Levanto Sage",
    description: "Levanto Sage checks each tool call against the conversation and asks you before one you did not ask for, and gives the agent sage_decide and sage_extract.",
    register(api) {
        const notify = (ctx, text) => {
            const system = api.runtime?.system;
            if (!ctx?.sessionKey || !system?.captureSessionGeneration || !system.postSessionNotice)
                return;
            const sessionKey = ctx.sessionKey;
            void (async () => {
                const generation = await system.captureSessionGeneration({ agentId: ctx.agentId, sessionKey });
                if (!generation)
                    return;
                await system.postSessionNotice({
                    generation,
                    notice: { type: "guard-unchecked", text },
                    idempotencyKey: `${PLUGIN_ID}:${Date.now()}:${noticeSeq++}`,
                    deliver: {},
                });
            })().catch((e) => api.logger.warn(`levanto-guard: could not post a notice (${e?.message ?? e})`));
        };
        const guard = createGuard(api.pluginConfig, { logger: api.logger, notify });
        const cfg = guard.config;
        if (cfg.agentTools && api.registerTool) {
            // A factory, so each run's tools can only read files in that run's workspace.
            api.registerTool((toolCtx) => createSageTools({ apiKey: guard.apiKey, baseUrl: cfg.baseUrl }, toolCtx?.workspaceDir), { names: [...OWN_TOOLS], workspaceAccess: "execute" });
        }
        if (cfg.guard) {
            // llm_input needs plugins.entries.levanto-guard.hooks.allowConversationAccess: true.
            api.on("llm_input", (event, ctx) => guard.onLlmInput(event, ctx));
            api.on("before_message_write", (event, ctx) => guard.onBeforeMessageWrite(event, ctx));
            api.on("after_tool_call", (event, ctx) => guard.onAfterToolCall(event, ctx));
            api.on("before_tool_call", (event, ctx) => guard.onBeforeToolCall(event, ctx));
        }
    },
};
