import type { Snapshot } from "./snapshot.ts";
import type { MessageLike } from "./entries.ts";
import { rawContextText } from "./vendor/context-retrieval.js";
import { receipt } from "./notes.ts";
import { phaseAddress } from "./reader.ts";

export function safeLocalText(text: string) {
	return text
		.replaceAll("\r\n", "\n")
		.replace(/[\p{Cc}\p{Bidi_Control}]/gu, (c) =>
			c === "\n" ? c : "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
		);
}

export type HistoryView =
	"preview" | "resume" | "users" | "receipts" | "decisions" | "failures" | "phases" | "notes";

export function excerpt(text: string, max = 320) {
	return text.length > max ? text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "") + "…" : text;
}

// A nested success survives an outer error. Read only the call outcome from
// Pi's receipt, never evaluate source or export its private argument details.
function outcomes(message: MessageLike) {
	const calls = (message as { details?: { calls?: unknown } }).details?.calls;
	if (message.toolName !== "codemode" || !Array.isArray(calls)) return {};
	const rows = calls.flatMap((c) =>
		c && typeof c.name === "string" && typeof c.status === "string"
			? [{ tool: excerpt(c.name, 80), status: excerpt(c.status, 32) }]
			: [],
	);
	const nested = rows.length > 16 ? [...rows.slice(0, 8), ...rows.slice(-8)] : rows;
	return { nested, nestedCount: calls.length };
}

// An adjacent tool result can be one of several parallel calls. Link only
// an unambiguous match in the same exchange, never the nearest name elsewhere.
function callingTag(s: Snapshot, parent: string | null, result: MessageLike) {
	if (!result.toolCallId) return;
	const seen = new Set<string>();
	while (parent && !seen.has(parent)) {
		seen.add(parent);
		const e = s.byId.get(parent);
		if (!e) break;
		const m = e.message;
		if (m?.role === "assistant") {
			const matches = Array.isArray(m.content)
				? m.content.filter((c) => c.type === "toolCall" && c.id === result.toolCallId)
				: [];
			if (matches.length === 1 && matches[0].name === result.toolName) return s.ordinals.get(parent);
			break;
		}
		if (m && m.role !== "toolResult") break;
		parent = e.parentId ?? null;
	}
}

export function workingHistory(s: Snapshot, view: Exclude<HistoryView, "preview">, before = Infinity) {
	const { state } = s;
	const users = [],
		results = [];
	const max = view === "resume" ? 5 : 16;
	const readUsers = view === "users" || view === "resume";
	const readResults = view === "receipts" || view === "resume" || view === "failures";
	let id = s.leafId;
	const visited = new Set<string>();
	while (id && !visited.has(id) && ((readUsers && users.length < max) || (readResults && results.length < max))) {
		visited.add(id);
		const e = s.byId.get(id);
		if (!e) break;
		const tag = s.ordinals.get(id),
			m = e.message;
		id = e.parentId ?? null;
		if (!tag || tag >= before || !m) continue;
		const source = { tag, time: e.timestamp ?? m.timestamp };
		if (readUsers && m.role === "user" && users.length < max)
			users.push({ ...source, kind: "user" as const, text: excerpt(rawContextText(m)) });
		if (readResults && m.role === "toolResult" && results.length < max) {
			if (view === "failures" && !m.isError) continue;
			const text = rawContextText(m);
			results.push({
				...source,
				kind: "receipt" as const,
				callTag: callingTag(s, id, m),
				tool: m.toolName,
				status: m.isError === undefined ? "unknown" : m.isError ? "failed" : "returned",
				...outcomes(m),
				text: excerpt(text),
			});
		}
	}
	const decisions =
		view !== "receipts" && view !== "resume" && view !== "decisions"
			? []
			: state.decisions
					.slice(0, view === "decisions" ? before - 1 : undefined)
					.map((d, index) => ({ d, position: index + 1 }))
					.filter(
						({ d }) =>
							view === "decisions" ||
							before === Infinity ||
							(d.atHostEntryId && (s.ordinals.get(d.atHostEntryId) ?? Infinity) < before),
					)
					.slice(-max)
					.reverse()
					.map(({ d, position }) => ({
						position,
						id: "decision:" + d.id,
						version: d.id,
						time: d.timestamp,
						reason: excerpt(d.reason!),
						at: d.atHostEntryId ? s.ordinals.get(d.atHostEntryId) : undefined,
						targets: d.targets.slice(0, 8).map((t) => {
							if (t.kind === "block") return "Compaction:" + t.blockId;
							if (t.kind === "write") return t.entryId;
							const tag = s.ordinals.get(t.entryId);
							return tag && (t.kind === "reasoning" ? "Reasoning:" : "#") + tag;
						}),
						count: d.targets.length,
					}));
	// A single application can deliver many notes at the same Session tag.
	// Use delivery order, including retired positions, for stable pagination.
	const notes = [];
	if (view === "notes" || view === "resume") {
		const delivered = [...state.notes.delivered.values()];
		for (let position = Math.min(delivered.length, before - 1); position > 0 && notes.length < max; position--) {
			const { draft } = delivered[position - 1];
			const identity = receipt(draft, state);
			if (identity.state !== "applied") continue;
			const replaces = draft.replaces?.flatMap((id) => {
				const old = state.notes.delivered.get(id);
				return old ? [{ id, version: old.draft.id }] : [];
			});
			notes.push({ ...identity, position, replaces, text: excerpt(draft.text), time: draft.timestamp });
		}
	}
	// Page in source order: rewriting an old conclusion must not move its
	// evidence past newer phases. Only committed chapters get an address here.
	const removed = new Set(state.applied.flatMap((t) => (t.kind === "block" ? [t.blockId] : [])));
	const phases =
		view !== "phases" && view !== "resume"
			? []
			: [...state.committedBlockIds]
					.flatMap((id) => {
						const block = state.blocks.get(id);
						if (!block || removed.has(id)) return [];
						const last = s.ordinals.get(block.originalBlockIds.at(-1)!);
						return last && last < before ? [{ block, last }] : [];
					})
					.sort((a, b) => b.last - a.last)
					.slice(0, max)
					.map(({ block, last }) => ({
						...phaseAddress(s, block.blockId),
						text: excerpt(block.text),
						time: block.timestamp,
						first: s.ordinals.get(block.originalBlockIds[0]),
						last,
						sourceCount: block.originalBlockIds.length,
						preservedUsers: block.change?.span?.users.length ?? 0,
						failures: block.originalBlockIds.filter((id) => s.byId.get(id)?.message?.isError).length,
						replaces: (block.change?.replaces ?? []).map((id) => phaseAddress(s, id)),
					}));
	const caution =
		"Newest first. Check later user corrections. Receipts describe past effects; verify live state before reporting or retrying.";
	switch (view) {
		case "users":
			return { caution, users };
		case "failures":
			return { caution, results };
		case "receipts":
			return { caution, results, decisions };
		case "decisions":
			return { caution, decisions };
		case "notes":
			return { caution, notes };
		case "phases":
			return { caution, phases };
		case "resume":
			return { caution, users, results, decisions, notes, phases };
	}
}
