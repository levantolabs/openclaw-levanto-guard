import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { VERSION } from "../src/version.ts";
import {
  DECIDE_PARAMETERS,
  createSageTools,
  decideRequest,
  extractBatchRequest,
  extractBatchResult,
  extractRequest,
  extractResult,
} from "../src/tools.ts";

const ws = mkdtempSync(join(tmpdir(), "lv-guard-ws-"));
writeFileSync(join(ws, "invoice.txt"), "Invoice 42. Total due: 1.930,78 €");
writeFileSync(join(ws, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
mkdirSync(join(ws, "sub"));
const outside = mkdtempSync(join(tmpdir(), "lv-guard-out-"));
writeFileSync(join(outside, "secret.txt"), "nope");
symlinkSync(join(outside, "secret.txt"), join(ws, "link.txt"));

test("package.json and the code agree on the version", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.version, VERSION);
  const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest.contracts.tools, ["sage_decide", "sage_extract", "sage_extract_batch"]);
});

test("decide: each kind builds the /decide body", () => {
  assert.deepEqual(decideRequest({ kind: "yesno", instructions: "Is it a refund request?", content: "Refund me" }), {
    content: "Refund me",
    question: { kind: "yesno", id: "yesno", instructions: "Is it a refund request?" },
  });
  const choice = decideRequest({ kind: "choice", instructions: "Team?", content: "x", options: [{ option: "billing" }, { option: "tech" }] });
  assert.deepEqual(choice.question.options, [{ option: "billing" }, { option: "tech" }]);
  const scale = decideRequest({ kind: "scale", instructions: "How urgent?", content: "x", levels: [{ level: 1 }, { level: 5 }] });
  assert.equal(scale.question.levels.length, 2);
  const tags = decideRequest({ kind: "tags", content: "x", tags: [{ id: "bug", name: "bug: something is broken" }] });
  assert.deepEqual(tags.question, { kind: "tags", id: "tags", tags: [{ id: "bug", name: "bug: something is broken" }] });
  const sort = decideRequest({ kind: "sort", instructions: "Most urgent first", items: [{ id: "a", content: "A" }, { id: "b", content: "B" }] });
  assert.deepEqual(sort.content, { kind: "list", value: [{ id: "a", content: "A" }, { id: "b", content: "B" }] });
});

test("decide: bad input says what is wrong", () => {
  assert.throws(() => decideRequest({ kind: "maybe" }), /kind must be one of/);
  assert.throws(() => decideRequest({ kind: "yesno", content: "x" }), /instructions is required/);
  assert.throws(() => decideRequest({ kind: "choice", instructions: "?", content: "x" }), /choice needs options/);
  assert.throws(() => decideRequest({ kind: "sort", instructions: "?", items: [{ id: "a", content: "A" }] }), /at least 2 items/);
  assert.throws(() => decideRequest({ kind: "sort", instructions: "?", content: "x", items: [] }), /sort orders items/);
  assert.throws(() => decideRequest({ kind: "yesno", instructions: "?" }), /Give content or file/);
});

test("decide: files come from the workspace only; images become image content", () => {
  const text = decideRequest({ kind: "yesno", instructions: "?", content: "Context", file: "invoice.txt" }, ws);
  assert.equal(text.content, "Context\n\nInvoice 42. Total due: 1.930,78 €");
  const img = decideRequest({ kind: "yesno", instructions: "?", file: "shot.png", content: "the ticket" }, ws);
  assert.deepEqual(img.content, { kind: "image", media: "data:image/png;base64,iVBORw==", text: "the ticket" });
  const options = Array.from({ length: 21 }, (_, i) => ({ option: `o${i}` }));
  assert.throws(() => decideRequest({ kind: "choice", instructions: "?", file: "shot.png", options }, ws), /up to 20 options/);
  assert.throws(() => decideRequest({ kind: "yesno", instructions: "?", file: "../x.txt" }, ws), /not found|outside/);
  assert.throws(() => decideRequest({ kind: "yesno", instructions: "?", file: join(outside, "secret.txt") }, ws), /outside the workspace/);
  assert.throws(() => decideRequest({ kind: "yesno", instructions: "?", file: "link.txt" }, ws), /outside the workspace/);
  assert.throws(() => decideRequest({ kind: "yesno", instructions: "?", file: "invoice.txt" }), /needs a workspace/);
});

test("extract: fields, a question, or [question]; text only", () => {
  const fields = { total: { type: "money" }, products: ["a product billed"] };
  assert.deepEqual(extractRequest({ content: "doc", fields }), { content: "doc", extract: fields });
  assert.deepEqual(extractRequest({ content: "doc", fields: "Who signed?" }).extract, "Who signed?");
  assert.deepEqual(extractRequest({ content: "doc", fields: ["Who signed?"] }).extract, ["Who signed?"]);
  assert.equal(extractRequest({ file: "invoice.txt", fields }, ws).content, "Invoice 42. Total due: 1.930,78 €");
  assert.throws(() => extractRequest({ content: "doc", fields: {} }), /fields must map/);
  assert.throws(() => extractRequest({ file: "shot.png", fields }, ws), /text only/);
});

test("extract: results become values plus where each was found", () => {
  const request = extractRequest({ content: "x", fields: { total: { type: "money" }, po: "", signers: [""] } });
  const body = {
    values: { total: { amount: 1930.78, currency: "EUR" }, po: null, signers: ["Ann"] },
    results: {
      total: { value: { amount: 1930.78, currency: "EUR" }, text: "1.930,78 €", start: 24, end: 34, probability: 0.98, probabilities: [] },
      po: { value: null, probability: 0.9 },
      signers: { values: [{ value: "Ann", text: "Ann", start: 0, end: 3, probability: 0.8 }] },
    },
    meta: { model: "m", mode: "fast", usage: {}, latency_ms: 10 },
  };
  assert.deepEqual(extractResult(body, request), {
    values: body.values,
    sources: {
      total: { status: "found", text: "1.930,78 €", start: 24, end: 34, probability: 0.98 },
      po: { status: "absent", probability: 0.9 },
      signers: [{ status: "found", text: "Ann", start: 0, end: 3, probability: 0.8 }],
    },
  });
  const q = extractRequest({ content: "x", fields: "Who signed?" });
  assert.deepEqual(extractResult({ values: null, results: { value: null, probability: null } }, q), { values: null, sources: { status: "undecided" } });
});

test("extract batch: contents in order, per-document errors kept", () => {
  const request = extractBatchRequest({ documents: [{ content: "a" }, { file: "invoice.txt" }], fields: { total: "" } }, ws);
  assert.deepEqual(request.contents, ["a", "Invoice 42. Total due: 1.930,78 €"]);
  assert.throws(() => extractBatchRequest({ documents: [{ content: "a" }, {}], fields: "x" }), /documents\[1\]: Give content or file/);
  assert.throws(() => extractBatchRequest({ documents: Array(65).fill({ content: "a" }), fields: "x" }), /up to 64/);
  const out = extractBatchResult({ results: [{ ok: true, values: { total: "1" }, results: { total: { value: "1", text: "1", start: 0, end: 1, probability: 0.9 } } }, { ok: false, error: "too long" }] }, request);
  assert.deepEqual(out.documents[1], { error: "too long" });
  assert.equal(out.documents[0].sources.total.status, "found");
});

test("the tools call the right endpoints and return JSON text plus details", async () => {
  const sent: any[] = [];
  const fetchImpl = (async (url: string, init: any) => {
    sent.push({ url, body: JSON.parse(init.body), auth: init.headers.Authorization });
    if (url.endsWith("/decide")) return new Response(JSON.stringify({ id: "1", kind: "tags", result: { tags: [{ id: "bug", probability: 0.9, applies: true }] }, meta: {} }));
    if (url.endsWith("/v1/extract")) return new Response(JSON.stringify({ values: { total: "1" }, results: { total: { value: "1", probability: 0.9, text: "1", start: 0, end: 1 } }, meta: {} }));
    return new Response(JSON.stringify({ detail: "bad" }), { status: 400 });
  }) as unknown as typeof fetch;
  const [decide, extract, batch] = createSageTools({ apiKey: () => "lv_live_k", baseUrl: "https://api.levanto.ai", fetchImpl }, ws);
  const d = await decide.execute("c1", { kind: "tags", content: "crash", tags: [{ id: "bug" }] });
  assert.deepEqual(d.details, { kind: "tags", tags: [{ id: "bug", probability: 0.9, applies: true }] });
  assert.equal(d.content[0].text, JSON.stringify(d.details));
  const e = await extract.execute("c2", { content: "1", fields: { total: "" } });
  assert.deepEqual((e.details as any).values, { total: "1" });
  await assert.rejects(batch.execute("c3", { documents: [{ content: "a" }], fields: "x" }), /Sage returned 400: bad/);
  assert.deepEqual(sent.map((s) => s.url), ["https://api.levanto.ai/decide", "https://api.levanto.ai/v1/extract", "https://api.levanto.ai/v1/extract/batch"]);
  assert.equal(sent[0].auth, "Bearer lv_live_k");
  await assert.rejects(decide.execute("c4", { kind: "nope" }), /kind must be one of/);
  const [noKey] = createSageTools({ apiKey: () => undefined, baseUrl: "https://api.levanto.ai", fetchImpl }, ws);
  await assert.rejects(noKey.execute("c5", { kind: "yesno", instructions: "?", content: "x" }), /No LEVANTO_API_KEY/);
});

test("the decide schema is closed and offers no reasoning or grounding", () => {
  assert.equal(DECIDE_PARAMETERS.additionalProperties, false);
  assert.ok(!JSON.stringify(DECIDE_PARAMETERS).includes("reasoning"));
  assert.ok(!JSON.stringify(DECIDE_PARAMETERS).includes("grounding"));
});
