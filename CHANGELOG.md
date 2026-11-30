# Changelog

## 0.2.0 (2026-11-30)

- Sage tools for the agent: `sage_decide` (yes/no, choice, scale, sort, tags; text or an image from the workspace), `sage_extract` and `sage_extract_batch` (typed values from documents). The guard never checks them.
- New settings: `guard` and `agentTools` switch each part off. `tools` is now `checkTools`; `enabled` is gone (use `plugins.entries.levanto-guard.enabled`).
- A call the guard can't check (no key, Sage unreachable, or conversation access off) is now blocked by default (`onError: "block"`); `allow` restores the old behaviour.
- Published on npm as `@levanto/openclaw-guard`.

## 0.1.0 (2026-11-30)

First version (not published): the tool-call guard. OpenClaw asks you before a tool call that changes, deletes or sends something you did not ask for. Approvals cover one call only.
