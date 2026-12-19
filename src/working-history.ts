import { planSpan, currentSource } from "./replacement.ts";
import { pairProjection } from "./reduction.ts";
import { toolGroups } from "./vendor/step-feedback.js";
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
	"status" | "preview" | "resume" | "users" | "receipts" | "decisions" | "failures" | "phases" | "notes";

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

// Only offer ranges that the normal phase planner accepts. Never auto-fold
// a failed wrapper: its siblings or its nested calls may have taken effect.
function archiveReview(s: Snapshot) {
	const groups = new Map<number, { ids: string[]; tags: string }>();
	for (const group of toolGroups(s.alignmentEntries)) {
		const members = s.alignmentEntries.slice(group.start, group.start + 1 + group.order.length);
		if (!members.every(e => e.ordinal)) continue;
		const ids = members.map(e => e.entryId);
		const tags = "#" + members[0].ordinal + "-" + members.at(-1)!.ordinal;
		for (const e of members) if (e.messages[0]?.isError) groups.set(e.ordinal!, { ids, tags });
	}
	const blocks = new Map<string, {state:string; phase:string}>();
	for (const block of s.state.blocks.values()) {
		if (s.state.retiredBlockIds.has(block.blockId) || !block.verified || !currentSource(block, s)) continue;
		const state = s.state.committedBlockIds.has(block.blockId) ? "summarized" : "queued";
		for (const id of block.originalBlockIds) blocks.set(id, {state, phase:"Compaction:"+block.blockId});
	}
	const pending = pairProjection(s).pendingIds;
	return (tag: number, id: string) => {
		const known = blocks.get(id);
		if (known) return known;
		const group = groups.get(tag);
		if (!group || group.ids.some(k => !s.visibleIds.has(k))) return {state:"unavailable"};
		if (group.ids.some(k => s.protectedIds.has(k))) return {state:"protected"};
		try {
			const plan = planSpan(s, group.tags, pending);
			if (plan.ids.length === group.ids.length && plan.ids.every((k,i) => k === group.ids[i]))
				return {state:"review", tags:group.tags};
		} catch { /* partial or conflicting edit; read the original instead */ }
		return {state:"unavailable"};
	};
}

type Budget = { countText?: (text:string) => number | undefined; empirical?: boolean };

// A page cursor belongs to its primary list. Resume is a sample; open the
// individual views for older rows. Receipts can also show decision context.
function page<T extends Record<string, unknown>>(source:T, primary:string | undefined, max:number,
	budget:number | undefined, profile:Budget) {
	const lists = Object.entries(source).filter(([,value]) => Array.isArray(value)) as [string, Record<string,unknown>[]][];
	const data = { ...source } as Record<string,unknown>;
	for (const [key] of lists) data[key] = [];
	function render(truncated:boolean) {
		const rows = primary ? data[primary] as Record<string,unknown>[] : [];
		const last = rows.at(-1);
		const more = primary && rows.length < (source[primary] as unknown[]).length;
		const next = primary ? {nextBefore:more ? last?.tag ?? last?.position ?? last?.last : null} : {};
		return { ...data as T, ...next, ...(truncated ? {truncated:true} : {}) };
	}
	if (budget === undefined) {
		for (const [key,rows] of lists) data[key] = rows.slice(0,max);
		return render(false);
	}
	// Count the JSON object, including cursor, escapes and the count itself.
	function measure(truncated:boolean) {
		const p = { ...render(truncated), tokenCount:0, estimated:!profile.countText || !!profile.empirical };
		let fallback = !profile.countText;
		for(let n=0;n<8;n++) {
			const json = JSON.stringify(p);
			let size;
			if (!fallback) {
				try { size = profile.countText!(json); } catch { /* retry as an estimate */ }
				if (!size || !Number.isSafeInteger(size) || size < 0) {
					fallback = p.estimated = true;
					continue;
				}
			} else {
				let units = 0;
				for (const c of json) units += c.charCodeAt(0) < 128 ? 1 : 4;
				size = Math.ceil(units / 4);
			}
			if (p.tokenCount === size) return size <= budget! ? p : undefined;
			p.tokenCount = size;
		}
	}
	const full = lists.reduce((n,[,rows]) => n+Math.min(max,rows.length),0);
	let accepted = 0;
	// Round robin protects the different evidence types on a small resume.
	for (let i=0;i<max;i++) for (const [key,rows] of lists) {
		const list = data[key] as Record<string,unknown>[];
		if (!rows[i] || list.length !== i) continue;
		const row = rows[i];
		const field = typeof row.text === "string" ? "text" : typeof row.reason === "string" ? "reason" : undefined;
		for (const length of [320,96,24]) {
			list.push(length === 320 || !field ? row : { ...row, [field]: excerpt(row[field] as string,length) });
			if (measure(accepted+1<full)) { accepted++; break; }
			list.pop();
			if (i || !field) break;
		}
		if (!list.length && key === primary) throw Error("Reading budget too small for the first record; raise tokenLimit");
	}
	const out = measure(accepted<full);
	if (!out || (full && !accepted)) throw Error("Reading budget too small; raise tokenLimit");
	return out;
}

export function workingHistory(s: Snapshot, view: Exclude<HistoryView, "preview" | "status">,
	before = Infinity, limit = view === "resume" ? 5 : 16, tokenLimit?:number, profile:Budget = {}) {
	const { state } = s;
	const users = [],
		results = [];
	const max = limit + 1;
	const archive = view === "failures" ? archiveReview(s) : undefined;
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
				archive: archive?.(tag, e.id),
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
			notes.push({ ...identity, position, replaces, newer: draft.newer, text: excerpt(draft.text), time: draft.timestamp });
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
	const emit = <T extends Record<string,unknown>>(data:T, primary?:string) =>
		page(data, primary, limit, tokenLimit, profile);
	switch (view) {
		case "users": return emit({ caution, users }, "users");
		case "failures": return emit({ caution, results }, "results");
		case "receipts": return emit({ caution, results, decisions }, "results");
		case "decisions": return emit({ caution, decisions }, "decisions");
		case "notes": return emit({ caution, notes }, "notes");
		case "phases": return emit({ caution, phases }, "phases");
		case "resume": return emit({ caution, users, results, decisions, notes, phases });
	}
}
