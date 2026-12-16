import { digest } from "./journal.ts";
import { parseTags } from "./tags.ts";
import { blockReadiness } from "./projection.ts";
import type { Snapshot } from "./snapshot.ts";
import type { BlockRecord } from "./store.ts";
import { pairProjection } from "./reduction.ts";

export type Replacement = { id: string; tags: string; replacementText: string; reason?: string };

export function sourceVersion(snapshot: Pick<Snapshot, "visible">, ids: string[]) {
	const wanted = new Set(ids);
	return digest(snapshot.visible.filter((e) => wanted.has(e.entryId)).map((e) => [e.entryId, e.messages]));
}

export function currentSource(block: BlockRecord, snapshot: Snapshot) {
	return !block.change || block.change.fingerprint === sourceVersion(snapshot, block.originalBlockIds);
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
		sourceEntryIds: b.originalBlockIds,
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
	const parsed = parseTags(tags);
	if (!parsed.targets.length || parsed.invalid.length) throw Error("Invalid targets");
	const selected = new Set<string>(),
		replaces = new Set<number>();
	for (const t of parsed.targets) {
		if (t.kind === "reasoning") throw Error("Use Reasoning:N with ctx_reduce only");
		if (t.kind === "message") {
			const source = snapshot.entryIdByOrdinal.get(t.ordinal);
			if (!source || !snapshot.visibleIds.has(source)) throw Error("Unavailable source");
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
			for (const id of b.originalBlockIds) selected.add(id);
		}
	}
	const ordered = snapshot.visible.filter((e) => selected.has(e.entryId));
	if (
		ordered.length !== selected.size ||
		snapshot.visible.indexOf(ordered.at(-1)!) - snapshot.visible.indexOf(ordered[0]) + 1 !== selected.size
	)
		throw Error("Select a contiguous current range");
	const ids = ordered.map((e) => e.entryId);
	const paired = pairProjection(snapshot).occupied;
	// A direct replacement supplies its entire body. A result mask remains
	// on the original and still applies if the block ever stops covering it.
	const results = new Set(ordered.filter(e => e.messages.length === 1 &&
		e.messages[0].role === "toolResult").map(e => e.entryId));
	if (
		ids.some((id) => paired.has(id)) ||
		state.pending.some(x => x.kind !== "block" && selected.has(x.entryId) && !results.has(x.entryId)) ||
		state.applied.some(x => x.kind === "message" && selected.has(x.entryId) && !results.has(x.entryId))
	)
		throw Error("Range overlaps a Pair or reduction");
	for (const b of state.blocks.values()) {
		if (state.retiredBlockIds.has(b.blockId) || replaces.has(b.blockId)) continue;
		if (
			b.originalBlockIds.some((id) => selected.has(id)) &&
			(b.change || state.committedBlockIds.has(b.blockId))
		)
			throw Error("Range overlaps an existing change; specify the active Compaction:N");
	}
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
			fingerprint: sourceVersion(snapshot, ids),
		},
	};
	const check = blockReadiness(block, snapshot.visibleIds, new Set(), snapshot.boundaryIds, snapshot.visible);
	if (!check.ready) throw Error("Invalid range: " + check.reason);
	return { record: block, receipt: receipt(block) };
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
