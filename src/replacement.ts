import { digest } from "./journal.ts";
import { parseTags } from "./tags.ts";
import { blockReadiness, splitToolPair, type VisibleEntry } from "./projection.ts";
import type { Snapshot } from "./snapshot.ts";
import type { BlockRecord } from "./store.ts";
import type { MessageLike } from "./entries.ts";
import { pairProjection, wholeMarks } from "./reduction.ts";
import { isRetryMessage } from "./pi-adapter.ts";
import { truncatedReasoning } from "./reasoning.ts";
import { sourceProtocol, type Overrides } from "./protocol.ts";
import { spentCallRanges, toolGroups } from "./vendor/step-feedback.js";

export type Replacement = { id: string; tags: string; replacementText: string; reason?: string };

export function sourceVersion(snapshot: Pick<Snapshot, "visible">, ids: string[]) {
	const wanted = new Set(ids);
	return digest(snapshot.visible.filter((e) => wanted.has(e.entryId)).map((e) => [e.entryId, e.messages]));
}

function spanIds(block: BlockRecord) {
	return block.change?.span
		? [...block.originalBlockIds, ...block.change.span.users]
		: block.originalBlockIds;
}

// A planning pass may try several derived states over one immutable visible
// list. Admission, edits and branch switches always rebuild that list.
const checked = new WeakMap<Snapshot["visible"], Map<BlockRecord, boolean>>();

export function currentSource(block: BlockRecord, snapshot: Snapshot) {
	if (!block.change) return true;
	let results = checked.get(snapshot.visible);
	if (!results) checked.set(snapshot.visible, results = new Map());
	const prior = results.get(block);
	if (prior !== undefined) return prior;
	const valid = matchesSource(block, snapshot);
	results.set(block, valid);
	return valid;
}

function matchesSource(block: BlockRecord, snapshot: Snapshot) {
	if (!block.change) return true;
	const ids = spanIds(block);
	if (block.change.span) {
		// Bind visible adjacency too: a host edit can restore a formerly hidden
		// message inside a pending phase without modifying either endpoint.
		const members = new Set(ids);
		const start = snapshot.visible.findIndex(e => members.has(e.entryId));
		if (start < 0 || !snapshot.visible.slice(start, start + ids.length).every(e => members.has(e.entryId)))
			return false;
	}
	return block.change.fingerprint === sourceVersion(snapshot, ids);
}

// span.users is the existing journal slot for retained inputs. Keep actual
// user counts separate from collaboration messages in receipts and readback.
export function retainedInputs(b: BlockRecord, s: Snapshot) {
	const ids = b.change?.span?.users ?? [];
	if (!ids.length) return { preservedUsers: 0 };
	const keep = new Set(ids);
	let preservedUsers = 0, preservedCustom = 0;
	for (const entry of s.visible) {
		if (!keep.has(entry.entryId)) continue;
		if (entry.messages.some(m => m.role === "user")) preservedUsers++;
		else if (isCustomEntry(entry)) preservedCustom++;
	}
	return { preservedUsers, ...(preservedCustom ? { preservedCustom } : {}) };
}

function coverage(b: BlockRecord, s: Snapshot) {
	const ids = b.originalBlockIds;
	const tail = ids.filter(id => s.protectedIds.has(id));
	const before = tail.length ? ids.slice(0, ids.indexOf(tail[0])) : [];
	// Report a possible earlier boundary, never split a Tool Pair or an
	// existing summary. This does not authorize a partial application.
	if (before.length) {
		const split = splitToolPair({ ...b, originalBlockIds: before }, s.visible);
		if (split) before.splice(Math.max(0, before.indexOf(split[0])));
		for (const prior of b.change?.replaces ?? []) {
			const covered = s.state.blocks.get(prior)?.originalBlockIds;
			if (!covered) continue;
			const start = before.indexOf(covered[0]);
			if (start >= 0 && !before.includes(covered.at(-1)!)) before.splice(start);
		}
	}
	return {
		first: s.ordinals.get(ids[0]), last: s.ordinals.get(ids.at(-1)!),
		sources: ids.length, ...retainedInputs(b, s),
		skipped: b.change?.span?.skipped ?? 0, protected: tail.length,
		...(tail.length && !s.state.committedBlockIds.has(b.blockId) && !s.state.retiredBlockIds.has(b.blockId)
			? { waiting: "protected tail; entire phase queued", firstProtected: s.ordinals.get(tail[0]),
				readyThrough: before.length ? s.ordinals.get(before.at(-1)!) : undefined } : {}),
	};
}

export function replacement(
	snapshot: Snapshot,
	input: Replacement | { id: string },
	blockId: number,
	now: string,
) {
	const { state } = snapshot;
	if (!input.id.trim() || input.id.length > 128) throw Error("Invalid change ID");
	const prior = [...state.blocks.values()].find((b) => b.change?.id === input.id);
	const receipt = (b: BlockRecord) => ({
		id: input.id,
		blockId: b.blockId,
		// A long phase should not spend the next request listing thousands of opaque IDs.
		...(b.originalBlockIds.length <= 12 ? { sourceEntryIds: b.originalBlockIds } : {}),
		coverage: coverage(b, snapshot),
		state: state.retiredBlockIds.has(b.blockId)
			? "superseded"
			: !currentSource(b, snapshot)
				? "conflict"
				: state.committedBlockIds.has(b.blockId)
					? "applied"
					: "queued",
	});
	if (!("tags" in input)) return { receipt: prior ? receipt(prior) : { id: input.id, state: "not-found" } };
	const { tags, replacementText, reason } = input;
	if (
		!replacementText.trim() ||
		Buffer.byteLength(replacementText) > 65536 ||
		tags.length > 4096 ||
		(reason?.length ?? 0) > 2000
	)
		throw Error("Invalid replacement or target budget");
	const hash = digest([tags, replacementText, reason]);
	if (prior) {
		if (prior.change!.digest !== hash) throw Error("Compression identity reused");
		return { receipt: receipt(prior) };
	}
	if (state.pairRecords.some((r) => r.id === input.id)) throw Error("Pair identity reused");
	const { users, ids, replaces, skipped, selected } = planSpan(snapshot, tags);
	const block: BlockRecord = {
		type: "block",
		id: input.id,
		blockId,
		runId: input.id,
		timestamp: now,
		atHostEntryId: snapshot.leafId,
		text: replacementText,
		verified: true,
		originalBlockIds: ids,
		change: {
			id: input.id,
			digest: hash,
			replaces: [...replaces],
			span: { users, skipped },
			fingerprint: sourceVersion(snapshot, [...selected]),
		},
	};
	return { record: block, receipt: receipt(block) };
}

const HOUSEKEEPING_TOOLS = new Set(["ctx_compress", "ctx_reduce", "ctx_write"]);
const MAX_TAG_SPAN = 10000;

function isCustomEntry(e: VisibleEntry) {
	return e.messages.length > 0 && e.messages.every((m) => m.role === "custom" && !isRetryMessage(m));
}

function isInvisibleControl(e: VisibleEntry, overrides?: Overrides) {
	return !e.boundary && e.messages.length > 0 &&
		e.messages.every((m) => isRetryMessage(m) || (e.messages.length === 1 &&
			truncatedReasoning(m, sourceProtocol(m.api, overrides))));
}

function isHousekeepingCall(
	call: { id?: string; name?: string; arguments?: unknown },
	results: readonly MessageLike[],
) {
	if (!call.name) return false;
	if (HOUSEKEEPING_TOOLS.has(call.name)) return true;
	if (call.name === "ctx_expand") {
		const view = (call.arguments as { view?: unknown } | undefined)?.view;
		return view === "status" || view === "preview";
	}
	if (call.name === "codemode") {
		const matches = results.filter((r) => r.toolCallId && r.toolCallId === call.id);
		if (matches.length !== 1) return false;
		const nested = (matches[0].details as { calls?: unknown } | undefined)?.calls;
		return Array.isArray(nested) && nested.length > 0 &&
			nested.every((c) => c && typeof c === "object" && (c as { status?: unknown }).status === "ok" &&
				typeof (c as { name?: unknown }).name === "string" && HOUSEKEEPING_TOOLS.has((c as { name: string }).name));
	}
	return false;
}

function isHousekeepingGroup(members: readonly VisibleEntry[]) {
	if (members.length < 2) return false;
	const initiator = members[0];
	if (initiator.boundary || initiator.messages.length !== 1) return false;
	const msg = initiator.messages[0];
	if (msg.role !== "assistant" || !Array.isArray(msg.content)) return false;
	if (msg.content.some(p => p.type !== "toolCall" && p.type !== "thinking" &&
		!(p.type === "text" && typeof p.text === "string" && !p.text.trim())))
		return false;
	const calls = msg.content.filter((p) => p.type === "toolCall");
	if (!calls.length) return false;
	const results: MessageLike[] = [];
	for (const member of members.slice(1)) {
		if (member.boundary || member.messages.length !== 1 || member.messages[0].role !== "toolResult") return false;
		const result = member.messages[0];
		if (result.isError !== false || !(typeof result.content === "string" ||
			(Array.isArray(result.content) && result.content.every(p => p.type === "text" && typeof p.text === "string"))))
			return false;
		results.push(result);
	}
	return calls.every((call) => isHousekeepingCall(call, results));
}

function formatOrdinalRange(first: number, last: number) {
	if (first >= last) return "#" + first;
	const parts: string[] = [];
	for (let from = first; from <= last; from += MAX_TAG_SPAN + 1) {
		const to = Math.min(last, from + MAX_TAG_SPAN);
		parts.push(from === to ? "#" + from : "#" + from + "-" + to);
	}
	return parts.join(",");
}

function entryTagsSummary(entries: readonly VisibleEntry[], activeBlockByEntry: ReadonlyMap<string, BlockRecord>) {
	const labels: string[] = [];
	const seenBlocks = new Set<number>();
	const seenKinds = new Set<string>();
	const addKind = (k: string) => { if (seenKinds.size < 3 && !seenKinds.has(k)) seenKinds.add(k); };
	const plainOrdinals: number[] = [];
	for (const e of entries) {
		const b = activeBlockByEntry.get(e.entryId);
		if (b) {
			if (!seenBlocks.has(b.blockId)) {
				seenBlocks.add(b.blockId);
				labels.push("Compaction:" + b.blockId);
			}
			continue;
		}
		if (e.ordinal !== undefined) plainOrdinals.push(e.ordinal);
		for (const m of e.messages) {
			if (m.role === "assistant" && Array.isArray(m.content)) {
				const calls = m.content.filter((p) => p.type === "toolCall" && typeof p.name === "string");
				if (calls.length) for (const c of calls) addKind(c.name!);
				else addKind("assistant");
			} else if (m.role === "toolResult") {
				addKind(m.toolName || "toolResult");
			} else if (m.role === "custom") {
				addKind(m.customType || "custom");
			} else {
				addKind(m.role);
			}
		}
	}
	if (plainOrdinals.length) {
		const first = plainOrdinals[0], last = plainOrdinals.at(-1)!;
		const span = first === last ? "#" + first : "#" + first + "-" + last;
		labels.push(seenKinds.size ? `${span} (${[...seenKinds].join(", ")})` : span);
	}
	return labels.join(", ") || `${entries.length} entries`;
}

/** Validate the effective span without manufacturing an edit, identity or receipt. */
export function planSpan(snapshot: Snapshot, tags: string, pendingIds = pairProjection(snapshot).pendingIds) {
	const { state } = snapshot;
	const endpoints = new Set<number>();
	const parsed = parseTags(tags, endpoints);
	let skipped = 0;
	if (!parsed.targets.length || parsed.invalid.length) throw Error("Invalid targets");
	const selected = new Set<string>(),
		explicitMessages = new Set<string>(),
		replaces = new Set<number>(),
		explicitBlockByEntry = new Map<string, number>();
	for (const t of parsed.targets) {
		if (t.kind === "write") throw Error("Merge Write notes separately");
		if (t.kind === "reasoning") throw Error("Use Reasoning:N with ctx_reduce only");
		if (t.kind === "message") {
			const source = snapshot.entryIdByOrdinal.get(t.ordinal);
			if (!source || (!snapshot.visibleIds.has(source) && endpoints.has(t.ordinal)))
				throw Error("Unavailable source #" + t.ordinal + "; choose visible endpoints");
			if (!snapshot.visibleIds.has(source)) {
				skipped++;
				continue;
			}
			selected.add(source);
			explicitMessages.add(source);
		} else {
			const b = state.blocks.get(t.blockId);
			if (
				!b ||
				!state.committedBlockIds.has(b.blockId) ||
				!currentSource(b, snapshot) ||
				[...state.pending, ...state.applied].some((x) => x.kind === "block" && x.blockId === t.blockId)
			)
				throw Error("P1 unavailable or superseded");
			replaces.add(b.blockId);
			for (const id of spanIds(b)) {
				selected.add(id);
				explicitBlockByEntry.set(id, b.blockId);
			}
		}
	}
	const start = snapshot.visible.findIndex(e => selected.has(e.entryId));
	let stop = snapshot.visible.length - 1;
	while (stop >= 0 && !selected.has(snapshot.visible[stop].entryId)) stop--;
	if (start < 0 || stop < start) throw Error("Unavailable source in current range");
	const ordered = snapshot.visible.slice(start, stop + 1);
	const orderedIds = new Set(ordered.map((e) => e.entryId));

	const appliedReducedBlocks = new Set(
		state.applied.flatMap((t) => (t.kind === "block" ? [t.blockId] : [])),
	);
	const pendingReducedBlocks = new Set(
		state.pending.flatMap((t) => (t.kind === "block" ? [t.blockId] : [])),
	);
	const reducedMessageIds = new Set(
		state.applied.flatMap((t) => (t.kind === "message" ? [t.entryId] : [])),
	);
	const activeBlockByEntry = new Map<string, BlockRecord>();
	for (const b of state.blocks.values()) {
		if (
			state.retiredBlockIds.has(b.blockId) ||
			!state.committedBlockIds.has(b.blockId) ||
			!currentSource(b, snapshot) ||
			appliedReducedBlocks.has(b.blockId)
		)
			continue;
		for (const id of b.originalBlockIds) activeBlockByEntry.set(id, b);
	}

	// When consolidating summaries, safely cross preserved user/custom inputs and
	// auto-absorb invisible or already-settled housekeeping gaps so routine
	// phase merges do not deadlock on bookkeeping or hidden deletions.
	const autoAbsorb = new Set<string>();
	const preservedGaps = new Set<string>();
	if (replaces.size) {
		for (const b of state.blocks.values()) {
			if (
				state.retiredBlockIds.has(b.blockId) ||
				!state.committedBlockIds.has(b.blockId) ||
				!currentSource(b, snapshot) ||
				!appliedReducedBlocks.has(b.blockId) ||
				pendingReducedBlocks.has(b.blockId)
			)
				continue;
			if (b.originalBlockIds.every((id) => orderedIds.has(id) && !selected.has(id))) {
				for (const id of b.originalBlockIds) autoAbsorb.add(id);
			}
		}
		// All marks alone are insufficient: errors, changed evidence and
		// incomplete groups can keep the original call live in projection.
		const folded = new Set(spentCallRanges(snapshot.alignmentEntries, wholeMarks(state).applied,
			snapshot.protectedIds, new Set(activeBlockByEntry.keys())).flatMap(r => r.sourceEntryIds));
		const groupMembers = new Set<string>();
		for (const group of toolGroups(snapshot.visible)) {
			const members = snapshot.visible.slice(group.start, group.start + 1 + group.order.length);
			for (const member of members) groupMembers.add(member.entryId);
			if (!members.every((m) => orderedIds.has(m.entryId) && !selected.has(m.entryId) && !activeBlockByEntry.has(m.entryId)))
				continue;
			if (members.every((m) => folded.has(m.entryId)) || isHousekeepingGroup(members)) {
				for (const member of members) autoAbsorb.add(member.entryId);
			}
		}
		for (const e of ordered) {
			if (selected.has(e.entryId) || autoAbsorb.has(e.entryId)) continue;
			if (e.boundary || activeBlockByEntry.has(e.entryId)) continue;
			if (e.messages.every((m) => m.role === "user")) {
				preservedGaps.add(e.entryId);
				continue;
			}
			if (isInvisibleControl(e, snapshot.protocolTemplates)) {
				autoAbsorb.add(e.entryId);
				continue;
			}
			if (isCustomEntry(e)) {
				if (reducedMessageIds.has(e.entryId)) autoAbsorb.add(e.entryId);
				else preservedGaps.add(e.entryId);
				continue;
			}
			if (!groupMembers.has(e.entryId) && reducedMessageIds.has(e.entryId) &&
				!e.messages.some(m => m.role === "toolResult" || (m.role === "assistant" &&
					Array.isArray(m.content) && m.content.some(p => p.type === "toolCall")))) {
				autoAbsorb.add(e.entryId);
			}
		}
	}

	const gaps: { start: number; end: number; entries: VisibleEntry[] }[] = [];
	for (let i = 0; i < ordered.length; i++) {
		const e = ordered[i];
		if (selected.has(e.entryId) || autoAbsorb.has(e.entryId) || preservedGaps.has(e.entryId)) continue;
		const last = gaps.at(-1);
		if (last && last.end === i - 1) {
			last.end = i;
			last.entries.push(e);
		} else {
			gaps.push({ start: i, end: i, entries: [e] });
		}
	}
	if (gaps.length) {
		const anchor = (startIdx: number, step: -1 | 1) => {
			for (let i = startIdx; i >= 0 && i < ordered.length; i += step) {
				const e = ordered[i];
				if (!selected.has(e.entryId)) continue;
				const blockId = explicitBlockByEntry.get(e.entryId);
				const ord = e.ordinal !== undefined ? "#" + e.ordinal : e.entryId;
				return blockId !== undefined ? `Compaction:${blockId} (${ord})` : ord;
			}
			return "";
		};
		const boundaryGap = gaps.find((g) => g.entries.some((e) => e.boundary));
		if (boundaryGap) {
			const left = anchor(boundaryGap.start - 1, -1);
			const right = anchor(boundaryGap.end + 1, 1);
			const between = left && right ? ` between ${left} and ${right}` : "";
			throw Error(`Select a contiguous current range: host summary boundary${between}; split into separate merges`);
		}
		const total = gaps.reduce((sum, g) => sum + g.entries.length, 0);
		const shown = gaps.slice(0, 4).map((g) => {
			const left = anchor(g.start - 1, -1);
			const right = anchor(g.end + 1, 1);
			const loc = left && right ? `${left}..${right} has ` : "";
			return loc + entryTagsSummary(g.entries, activeBlockByEntry);
		});
		const extra = gaps.length > 4 ? ` (+${gaps.length - 4} more)` : "";
		const firstOrd = ordered.find((e) => e.ordinal !== undefined)?.ordinal;
		const lastOrd = [...ordered].reverse().find((e) => e.ordinal !== undefined)?.ordinal;
		const fullSpan = firstOrd !== undefined && lastOrd !== undefined ? formatOrdinalRange(firstOrd, lastOrd) : undefined;
		const guidance = fullSpan
			? replaces.size
				? ` Inspect and include them with tags "${fullSpan}", or merge each contiguous run separately.`
				: ` Use tags "${fullSpan}" to cover the full span, or summarize each run separately.`
			: "";
		throw Error(`Select a contiguous current range: ${gaps.length} gap(s) (${total} entries): ${shown.join("; ")}${extra}.${guidance}`);
	}
	for (const id of autoAbsorb) selected.add(id);
	for (const id of preservedGaps) selected.add(id);
	if (ordered.length !== selected.size) throw Error("Unavailable source in current range");
	if (ordered.some(e => pendingIds.has(e.entryId)))
		throw Error("Apply the pending Pair before summarizing this phase");
	// A range can consume an entire active summary. It must not silently
	// extend a partial selection to include the rest of a previous phase.
	const inherited = new Set<string>();
	for (const b of state.blocks.values()) {
		if (state.retiredBlockIds.has(b.blockId) || !currentSource(b, snapshot) ||
			!b.originalBlockIds.some(id => selected.has(id))) continue;
		if (!state.committedBlockIds.has(b.blockId)) {
			if (b.change) throw Error("Range overlaps pending change " + b.change.id);
			continue;
		}
		if (!b.originalBlockIds.every(id => selected.has(id)) ||
			state.pending.some(t => t.kind === "block" && t.blockId === b.blockId))
			throw Error("Range overlaps Compaction:" + b.blockId + "; include the entire settled block");
		replaces.add(b.blockId);
		for (const id of b.originalBlockIds) inherited.add(id);
	}
	const users: string[] = [], ids: string[] = [];
	for (const e of ordered) {
		// A legacy block may itself have replaced a user message. Rewriting
		// that block must not independently restore any of its hidden sources.
		const isUser = e.messages.some(m => m.role === "user");
		const isPreservedCustom = !explicitMessages.has(e.entryId) && !autoAbsorb.has(e.entryId) && isCustomEntry(e);
		if (!inherited.has(e.entryId) && (isUser || isPreservedCustom)) users.push(e.entryId);
		else ids.push(e.entryId);
	}
	if (!ids.length) throw Error("Only user messages selected; include completed work");
	const block = { originalBlockIds: ids, verified: true, blockId: 0, text: "" };
	const check = blockReadiness(block, snapshot.visibleIds, new Set(), snapshot.boundaryIds, snapshot.visible);
	if (!check.ready) {
		const group = check.reason === "incomplete-tool-pair" && splitToolPair(block, snapshot.visible);
		const hint = group ? "; include the full call group #" + snapshot.ordinals.get(group[0]) +
			"-" + snapshot.ordinals.get(group.at(-1)!) : "";
		throw Error("Invalid range: " + check.reason + hint);
	}
	return { users, ids, replaces, skipped, selected };
}

/** Replacing a block retires its identity only in the same cursor as adoption. */
export function adopt(state: Snapshot["state"], ready: BlockRecord[]) {
	const committedBlockIds = new Set(state.committedBlockIds);
	for (const block of ready) {
		for (const id of block.change?.replaces ?? []) committedBlockIds.delete(id);
		committedBlockIds.add(block.blockId);
	}
	return committedBlockIds;
}
