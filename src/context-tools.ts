import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { DynamiteRuntime, HostView } from "./runtime.ts";
import type { PairEdit } from "./vendor/tool-pairs.js";
import { queryOutcome, refusal } from "./read-results.ts";

const tokenLimit = Type.Optional(Type.Integer({ minimum: 1, maximum: 65536 }));
const result = (data: unknown) => ({
	content: [{ type: "text" as const, text: JSON.stringify(data) }],
	details: {},
});
// Keep the ordinary text envelope for direct tools. Codemode receives the
// identical JSON value (no undefined fields and no second parse in scripts).
const readResult = (data: object) => {
	const reply = result(data);
	return { ...reply, structuredContent: JSON.parse(reply.content[0].text) };
};
const invalid = (hint: string) => readResult(refusal("invalid_request", hint));
const miss = Type.Object({ ok: Type.Literal(false), reason: Type.String(), hint: Type.String(),
	tokenLimit: Type.Optional(Type.Integer()), requiredTokens: Type.Optional(Type.Integer()) }, { additionalProperties: true });
const strict = { additionalProperties: false };

export function registerContextTools(
	pi: ExtensionAPI,
	runtime: DynamiteRuntime,
	view: (ctx: ExtensionContext) => HostView,
) {
	pi.registerTool({
		name: "ctx_write",
		label: "Prepare an Agent note",
		description: "Save text for the next applied cleanup. Optional key updates a queued draft. Check ctx_expand({view:'preview'}); withdraw with withdraw (Write ID) + version. Writes alone never trigger cleanup. Recheck live tasks and later user instructions. Already applied notes: ctx_reduce by Write ID, or ctx_compress on Write IDs alone.",
		parameters: Type.Object({
			text: Type.Optional(Type.String()), key: Type.Optional(Type.String()),
			withdraw: Type.Optional(Type.String()), version: Type.Optional(Type.String()),
		}, strict),
		async execute(id, args, signal, _update, ctx) {
			signal?.throwIfAborted();
			return result(runtime.queueNote(view(ctx), args, id));
		},
	});
	pi.registerTool({
		name: "ctx_search",
		label: "Find session evidence",
		description:
			"Find original entries, summaries, delivered notes and recorded decisions on this branch. Use exact for a literal. When complete=false, more sources are being indexed: repeat the query without cursor to advance coverage; empty hits are provisional. Follow cursor for more hits in the current scan. Pass hit id + version and readHint offset + tokenLimit to ctx_expand. Codemode returns an object. Check r.ok===false for a budget, query or cursor issue (reason, hint) before using r.hits.",
		outputSchema: Type.Union([Type.Object({ hits: Type.Array(Type.Unknown()), complete: Type.Boolean() }, { additionalProperties: true }), miss]),
		parameters: Type.Object(
			{
				query: Type.String(),
				mode: Type.Optional(Type.Union([Type.Literal("exact"), Type.Literal("lexical")])),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
				maxChars: Type.Optional(Type.Integer({ minimum: 1, maximum: 24000 })),
				tokenLimit,
				cursor: Type.Optional(Type.String()),
				includeResident: Type.Optional(Type.Boolean()),
			},
			strict,
		),
		async execute(_id, args, signal, _update, ctx) {
			signal?.throwIfAborted();
			const reader = runtime.reader(view(ctx));
			return readResult(queryOutcome("search", args, () => reader.search(args)));
		},
	});
	pi.registerTool({
		name: "ctx_expand",
		label: "Read original evidence",
		description:
			"Codemode returns an object. Check r.ok===false (reason, hint) before using a page. All reads accept tokenLimit. By tag or id + version: text, nextOffset (UTF-16), character limit, optional key /call/path or /result. Or view: status for cheap before/after/notes (asOf=request or current), preview for edits + tail. Both return a whole forecast or insufficient_budget with requiredTokens. History limit 1–16 per category: resume samples, users/receipts/failures/phases/decisions/notes page by nextBefore as before. Check callTag and nested effects before retrying failures.",
		outputSchema: Type.Union([Type.Object({}, { additionalProperties: true }), miss]),
		parameters: Type.Object(
			{
				id: Type.Optional(Type.String()),
				version: Type.Optional(Type.String()),
				tag: Type.Optional(Type.Integer({ minimum: 1 })),
				view: Type.Optional(Type.Union([Type.Literal("status"), Type.Literal("preview"), Type.Literal("resume"),
					Type.Literal("users"), Type.Literal("receipts"), Type.Literal("decisions"), Type.Literal("failures"), Type.Literal("phases"), Type.Literal("notes")])),
				before: Type.Optional(Type.Integer({ minimum: 1 })),
				key: Type.Optional(Type.String()),
				offset: Type.Optional(Type.Integer({ minimum: 0 })),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 24000 })),
				tokenLimit,
			},
			strict,
		),
		async execute(_id, args, signal, _update, ctx) {
			signal?.throwIfAborted();
			if (args.view !== undefined) {
				if (args.before !== undefined && !["users","receipts","decisions","failures","phases","notes"].includes(args.view))
					return invalid("Use before with users, receipts, decisions, failures, phases or notes");
				if (Object.keys(args).some(k => !["view","before","limit","tokenLimit"].includes(k)))
					return invalid("Use view separately from an original read");
				if ((args.view === "status" || args.view === "preview") && args.limit !== undefined)
					return invalid("Use tokenLimit for a whole forecast; limit is for pages");
				if (args.limit !== undefined && args.limit > 16) return invalid("History limit is 1–16 per category");
				return readResult(runtime.history(view(ctx), args.view, args.before, args.limit, args.tokenLimit));
			}
			if (args.before !== undefined) return invalid("Use before with a history view");
			const reader = runtime.reader(view(ctx));
			return readResult(queryOutcome("expand", args, () => reader.expand(args)));
		},
	});
	pi.registerTool({
		name: "ctx_compress",
		label: "Replace history or edit completed tools",
		description:
			"Summarize a finished phase with id + tags (#2-300) + replacementText. Include complete calls. Earlier reductions, edited pairs and whole summaries can be consolidated. User instructions stay in place; hidden gaps are skipped. A protected phase waits as one unit. Merge summaries with Compaction:1-3 or Compaction:1,Compaction:2. To revise Agent notes, use only their Write IDs. Preserve decisions, corrections and IDs. Alternatively use id + edits for completed tool pairs. Pass id alone to inspect the receipt. Each resultTag is atomic. Set string value or keep:true by JSON Pointer under /call or whole /result. patch preserves other fields. replace masks unspecified strings with <dynamite-holder>. You can still edit /call after ctx_reduce on results; marked results stay omitted when applied. Read originals via ctx_expand.",
		parameters: Type.Object(
			{
				id: Type.String(),
				tags: Type.Optional(Type.String()),
				replacementText: Type.Optional(Type.String()),
				reason: Type.Optional(Type.String()),
				edits: Type.Optional(
					Type.Array(
						Type.Object(
							{
								resultTag: Type.Integer({ minimum: 1 }),
								mode: Type.Union([Type.Literal("patch"), Type.Literal("replace")]),
								changes: Type.Array(
									Type.Object(
										{
											key: Type.String(),
											value: Type.Optional(Type.String()),
											keep: Type.Optional(Type.Boolean()),
										},
										strict,
									),
								),
							},
							strict,
						),
						{ minItems: 1, maxItems: 32 },
					),
				),
			},
			strict,
		),
		async execute(_id, args, signal, _update, ctx) {
			signal?.throwIfAborted();
			if (args.tags !== undefined || args.replacementText !== undefined || args.reason !== undefined) {
				if (args.edits || !args.tags || !args.replacementText) throw Error("Supply tags and replacementText without edits");
				return result(runtime.compression({id:args.id,tags:args.tags,replacementText:args.replacementText,reason:args.reason},view(ctx)));
			}
			return result(
				runtime.pairChange(
					args.edits ? { id: args.id, edits: args.edits as PairEdit[] } : { id: args.id },
					view(ctx),
				),
			);
		},
	});
}
