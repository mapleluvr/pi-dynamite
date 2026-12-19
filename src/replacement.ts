import { digest } from "./journal.ts";
import { parseTags } from "./tags.ts";
import { blockReadiness, splitToolPair } from "./projection.ts";
import type { Snapshot } from "./snapshot.ts";
import type { BlockRecord } from "./store.ts";
import { pairProjection } from "./reduction.ts";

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
		sources: ids.length, preservedUsers: b.change?.span?.users.length ?? 0,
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

/** Validate the effective span without manufacturing an edit, identity or receipt. */
export function planSpan(snapshot: Snapshot, tags: string, pendingIds = pairProjection(snapshot).pendingIds) {
	const { state } = snapshot;
	const endpoints = new Set<number>();
	const parsed = parseTags(tags, endpoints);
	let skipped = 0;
	if (!parsed.targets.length || parsed.invalid.length) throw Error("Invalid targets");
	const selected = new Set<string>(),
		replaces = new Set<number>();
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
			for (const id of spanIds(b)) selected.add(id);
		}
	}
	const start = snapshot.visible.findIndex(e => selected.has(e.entryId));
	let stop = snapshot.visible.length - 1;
	while (stop >= 0 && !selected.has(snapshot.visible[stop].entryId)) stop--;
	const ordered = snapshot.visible.slice(start, stop + 1);
	// Two summaries can be adjacent in the work history with an intervening
	// user correction. Bind the correction to the span but leave it in place.
	for (const e of ordered) {
		if (selected.has(e.entryId)) continue;
		if (!replaces.size || !e.messages.every(m => m.role === "user"))
			throw Error("Select a contiguous current range");
		selected.add(e.entryId);
	}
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
		if (!inherited.has(e.entryId) && e.messages.some(m => m.role === "user")) users.push(e.entryId);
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
