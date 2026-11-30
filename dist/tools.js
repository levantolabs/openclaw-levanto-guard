// Sage as agent tools: sage_decide (POST /decide), sage_extract (POST /v1/extract)
// and sage_extract_batch (POST /v1/extract/batch). Same shapes as the Levanto
// MCP server's decide / extract / extract_batch.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { SageError, KEY_ENV, postSage } from "./sage.js";
export const KINDS = ["yesno", "choice", "scale", "sort", "tags"];
export const FIELD_TYPES = ["text", "integer", "decimal", "money", "date", "time", "datetime", "duration"];
const MAX_TEXT_FILE = 2 * 1024 * 1024;
const MAX_IMAGE_FILE = 4 * 1024 * 1024;
const IMAGE_TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
const DECIDE_LIMIT = "Sage reads up to 32K tokens of content (128K on the Growth plan)";
const EXTRACT_LIMIT = "extraction reads up to 16K tokens per request";
export class ToolInputError extends Error {
}
// ---------- Schemas the model sees ----------
const CONTENT_PROPS = {
    content: { type: "string", description: "The text to judge. With an image file, the context to judge it with." },
    file: {
        type: "string",
        description: "Path to a text file or a PNG, JPEG or WebP image in the workspace. Text is added after content.",
    },
};
export const DECIDE_PARAMETERS = {
    type: "object",
    properties: {
        kind: { type: "string", enum: [...KINDS], description: "The type of decision." },
        instructions: {
            type: "string",
            description: "The question or rule, as you would brief a careful colleague. Required, except for tags.",
        },
        ...CONTENT_PROPS,
        options: {
            type: "array",
            description: "choice only: 2-256 options (20 with an image). A one-line description makes each option clearer.",
            items: {
                type: "object",
                properties: { option: { type: "string" }, description: { type: "string" } },
                required: ["option"],
                additionalProperties: false,
            },
        },
        levels: {
            type: "array",
            description: "scale only: 2-26 distinct whole numbers, e.g. 1 to 5, each best with a one-line description.",
            items: {
                type: "object",
                properties: { level: { type: "integer" }, description: { type: "string" } },
                required: ["level"],
                additionalProperties: false,
            },
        },
        tags: {
            type: "array",
            description: "tags only: 1-120 tags. name is the label plus one line of meaning.",
            items: {
                type: "object",
                properties: { id: { type: "string" }, name: { type: "string" } },
                required: ["id"],
                additionalProperties: false,
            },
        },
        items: {
            type: "array",
            description: "sort only: the things to order (2-120). Put any context in instructions.",
            items: {
                type: "object",
                properties: { id: { type: "string" }, content: { type: "string" } },
                required: ["id", "content"],
                additionalProperties: false,
            },
        },
    },
    required: ["kind"],
    additionalProperties: false,
};
const FIELD_SPEC = {
    anyOf: [
        { type: "string", description: 'What counts as this field ("" if the name says it all).' },
        {
            type: "object",
            properties: { type: { type: "string", enum: FIELD_TYPES }, definition: { type: "string" } },
            additionalProperties: false,
        },
        {
            type: "array",
            minItems: 1,
            maxItems: 1,
            description: "One spec in a list: every mention.",
            items: {
                anyOf: [
                    { type: "string" },
                    {
                        type: "object",
                        properties: { type: { type: "string", enum: FIELD_TYPES }, definition: { type: "string" } },
                        additionalProperties: false,
                    },
                ],
            },
        },
    ],
};
const FIELDS_PROP = {
    description: "What to find: an object of field name → spec (up to 256 fields; past 64, the document is read again, and charged, per 64), " +
        "a question string for one answer, or [question] for every answer.",
    anyOf: [
        { type: "object", additionalProperties: FIELD_SPEC },
        { type: "string" },
        { type: "array", items: { type: "string" }, minItems: 1, maxItems: 1 },
    ],
};
const TEXT_DOC_PROPS = {
    content: { type: "string", description: "The document text." },
    file: { type: "string", description: "Path to a text file in the workspace, read instead of, or after, content." },
};
export const EXTRACT_PARAMETERS = {
    type: "object",
    properties: { ...TEXT_DOC_PROPS, fields: FIELDS_PROP },
    required: ["fields"],
    additionalProperties: false,
};
export const EXTRACT_BATCH_PARAMETERS = {
    type: "object",
    properties: {
        documents: {
            type: "array",
            description: "Up to 64 documents, each with content or file.",
            maxItems: 64,
            items: { type: "object", properties: TEXT_DOC_PROPS, additionalProperties: false },
        },
        fields: FIELDS_PROP,
    },
    required: ["documents", "fields"],
    additionalProperties: false,
};
export const DECIDE_DESCRIPTION = `Answer a question about content with a typed decision from Levanto Sage. kind:
- yesno: answer "yes", "no" or null, and probability (P(yes)).
- choice: one of options (2-256, 20 with an image); chosen is null when too close to call.
- scale: levels (2-26 whole numbers); returns expectation (fractional level) and confidence.
- sort: items to order best first by the instructions; returns sorted item ids.
- tags: which tags apply (1-120); each tag's applies is true, false or null.
Put the rule in instructions and the facts in content (or file). Content: up to 32K tokens (128K on the Growth plan). null means not sure: never read it as "no".`;
export const EXTRACT_DESCRIPTION = `Pull typed values out of a document with Levanto Sage. fields maps each name to:
- a description string ("" if the name says it all),
- {"type", "definition"} with type ${FIELD_TYPES.join(", ")},
- or a one-item list of either, for every mention (["a product billed"]).
fields can also be a question string (one answer) or [question] (every answer).
Returns values (null when the document doesn't state it or Sage isn't sure) and, per field, its source: found (text, offsets, probability), absent or undecided.
Values come only from what the text states: extract the parts and compute yourself. Up to 16K tokens per request; split longer documents and use sage_extract_batch.`;
export const EXTRACT_BATCH_DESCRIPTION = `The same fields from up to 64 documents in one call, with Levanto Sage. fields works as in sage_extract.
Returns, per document in order, its values and sources as sage_extract returns them, or its error.`;
// ---------- Files ----------
/** A path inside the workspace, after following links; anything else is refused. */
export function workspacePath(file, workspaceDir) {
    if (!workspaceDir)
        throw new ToolInputError("file needs a workspace; pass the text in content instead.");
    const root = realpathSync(workspaceDir);
    let real;
    try {
        real = realpathSync(resolve(root, file));
    }
    catch {
        throw new ToolInputError(`File not found: ${file}`);
    }
    const rel = relative(root, real);
    if (rel.startsWith("..") || isAbsolute(rel))
        throw new ToolInputError(`${file} is outside the workspace.`);
    return real;
}
function readText(path, limit) {
    const size = statSync(path).size;
    if (size > MAX_TEXT_FILE)
        throw new ToolInputError(`${path} is ${Math.round(size / 1024)} KB; ${limit}, so pass the part that matters.`);
    const buf = readFileSync(path);
    if (buf.includes(0))
        throw new ToolInputError(`${path} isn't a text file. Images must be PNG, JPEG or WebP.`);
    return buf.toString("utf8");
}
/** The request `content`: text, or an image with its context. */
export function buildContent(args, { allowImage, workspaceDir }) {
    const text = typeof args.content === "string" ? args.content : "";
    if (args.file === undefined || args.file === null || args.file === "") {
        if (!text.trim())
            throw new ToolInputError("Give content or file.");
        return text;
    }
    const path = workspacePath(String(args.file), workspaceDir);
    const type = IMAGE_TYPES[extname(path).toLowerCase()];
    if (type) {
        if (!allowImage)
            throw new ToolInputError("sage_extract reads text only. For an image, use sage_decide.");
        if (statSync(path).size > MAX_IMAGE_FILE)
            throw new ToolInputError(`${args.file} is over 4 MiB; images can be up to 4 MiB.`);
        const media = `data:${type};base64,${readFileSync(path).toString("base64")}`;
        return text.trim() ? { kind: "image", media, text } : { kind: "image", media };
    }
    const fileText = readText(path, allowImage ? DECIDE_LIMIT : `${EXTRACT_LIMIT}: split it and use sage_extract_batch`);
    return text.trim() ? `${text}\n\n${fileText}` : fileText;
}
// ---------- Requests ----------
export function decideRequest(args, workspaceDir) {
    const kind = args?.kind;
    if (!KINDS.includes(kind))
        throw new ToolInputError(`kind must be one of ${KINDS.join(", ")}.`);
    const hasInstructions = typeof args.instructions === "string" && args.instructions.trim();
    if (!hasInstructions && kind !== "tags")
        throw new ToolInputError("instructions is required.");
    const question = { kind, id: kind };
    if (hasInstructions)
        question.instructions = args.instructions;
    const need = { choice: "options", scale: "levels", tags: "tags" }[kind];
    if (need) {
        if (!Array.isArray(args[need]) || !args[need].length)
            throw new ToolInputError(`${kind} needs ${need}.`);
        question[need] = args[need];
    }
    let content;
    if (kind === "sort") {
        // Content and file have no place in a sort, so they are refused, not dropped.
        if (args.content !== undefined || args.file !== undefined) {
            throw new ToolInputError("sort orders items: put the things to order in items and any context in instructions.");
        }
        if (!Array.isArray(args.items) || args.items.length < 2)
            throw new ToolInputError("sort needs at least 2 items.");
        content = { kind: "list", value: args.items };
    }
    else {
        if (args.items !== undefined)
            throw new ToolInputError("items are for sort; give content or file.");
        content = buildContent(args, { allowImage: true, workspaceDir });
        if (kind === "choice" && typeof content === "object" && args.options.length > 20) {
            throw new ToolInputError("choice with an image takes up to 20 options.");
        }
    }
    return { content, question };
}
/** The `extract` of a request: fields by name, a question string, or [question]. */
function extractSpec(fields) {
    if (typeof fields === "string" && fields.trim())
        return fields;
    if (Array.isArray(fields) && fields.length === 1 && typeof fields[0] === "string" && fields[0].trim())
        return fields;
    if (fields && typeof fields === "object" && !Array.isArray(fields) && Object.keys(fields).length)
        return fields;
    throw new ToolInputError("fields must map at least one field name to a description, or be a question string, or [question].");
}
export function extractRequest(args, workspaceDir) {
    return { content: buildContent(args ?? {}, { allowImage: false, workspaceDir }), extract: extractSpec(args?.fields) };
}
export function extractBatchRequest(args, workspaceDir) {
    const docs = args?.documents;
    if (!Array.isArray(docs) || !docs.length)
        throw new ToolInputError("documents must list at least one document.");
    if (docs.length > 64)
        throw new ToolInputError(`documents has ${docs.length} documents; sage_extract_batch takes up to 64 per call.`);
    const extract = extractSpec(args.fields);
    const contents = docs.map((d, i) => {
        try {
            return buildContent(d ?? {}, { allowImage: false, workspaceDir });
        }
        catch (e) {
            throw e instanceof ToolInputError ? new ToolInputError(`documents[${i}]: ${e.message}`) : e;
        }
    });
    return { contents, extract };
}
// ---------- Results ----------
/** What the agent gets back from sage_decide: the kind and its result. */
export function decideResult(body) {
    return { kind: body?.kind, ...(body?.result ?? {}) };
}
const has = (v) => v !== null && v !== undefined;
/** One value's evidence: found (text, offsets, probability), absent (and how sure), or undecided. */
function evidence(r) {
    if (!r || typeof r !== "object")
        return { status: "undecided" };
    let out;
    if (has(r.value)) {
        out = { status: "found", text: r.text, start: r.start, end: r.end, probability: r.probability };
        for (const k of Object.keys(out))
            if (!has(out[k]))
                delete out[k];
    }
    else if (has(r.probability)) {
        out = { status: "absent", probability: r.probability };
    }
    else {
        out = { status: "undecided" };
    }
    if (r.parse_error)
        out.parse_error = r.parse_error;
    return out;
}
const fieldSources = (r) => (Array.isArray(r?.values) ? r.values.map(evidence) : evidence(r));
/** What the agent gets back from sage_extract: values, and per field where each value came from. */
export function extractResult(body, request) {
    const results = body?.results;
    let sources;
    if (typeof request?.extract === "string" || Array.isArray(request?.extract)) {
        sources = fieldSources(results);
    }
    else {
        sources = {};
        for (const [name, r] of Object.entries(results ?? {}))
            sources[name] = fieldSources(r);
    }
    return { values: body?.values ?? null, sources };
}
export function extractBatchResult(body, request) {
    return {
        documents: (body?.results ?? []).map((item) => item?.ok ? extractResult(item, request) : { error: item?.error ?? "failed" }),
    };
}
function toolResult(out) {
    return { content: [{ type: "text", text: JSON.stringify(out) }], details: out };
}
/** The three tools for one run. `workspaceDir` bounds the files they may read. */
export function createSageTools(deps, workspaceDir) {
    const call = async (path, payload, timeoutMs, signal) => {
        const key = deps.apiKey();
        if (!key)
            throw new Error(`No ${KEY_ENV} in the Gateway's environment or the plugin's apiKey.`);
        const opts = { key, baseUrl: deps.baseUrl, timeoutMs, signal, fetchImpl: deps.fetchImpl };
        try {
            return await postSage(path, payload, opts);
        }
        catch (e) {
            if (e instanceof SageError && e.status === 413) {
                throw new Error(`Too long for one request (413): ${EXTRACT_LIMIT}. Split the document and use sage_extract_batch.`);
            }
            throw e instanceof SageError ? new Error(e.message) : e;
        }
    };
    // Errors are thrown: OpenClaw turns them into a failed tool result.
    const build = (f) => {
        try {
            return f();
        }
        catch (e) {
            throw e instanceof ToolInputError ? new Error(e.message) : e;
        }
    };
    return [
        {
            name: "sage_decide",
            label: "Sage decide",
            description: DECIDE_DESCRIPTION,
            parameters: DECIDE_PARAMETERS,
            executionMode: "sequential",
            async execute(_id, params, signal) {
                const request = build(() => decideRequest(params, workspaceDir));
                return toolResult(decideResult(await call("/decide", request, 15_000, signal)));
            },
        },
        {
            name: "sage_extract",
            label: "Sage extract",
            description: EXTRACT_DESCRIPTION,
            parameters: EXTRACT_PARAMETERS,
            executionMode: "sequential",
            async execute(_id, params, signal) {
                const request = build(() => extractRequest(params, workspaceDir));
                return toolResult(extractResult(await call("/v1/extract", request, 30_000, signal), request));
            },
        },
        {
            name: "sage_extract_batch",
            label: "Sage extract batch",
            description: EXTRACT_BATCH_DESCRIPTION,
            parameters: EXTRACT_BATCH_PARAMETERS,
            executionMode: "sequential",
            async execute(_id, params, signal) {
                const request = build(() => extractBatchRequest(params, workspaceDir));
                return toolResult(extractBatchResult(await call("/v1/extract/batch", request, 60_000, signal), request));
            },
        },
    ];
}
