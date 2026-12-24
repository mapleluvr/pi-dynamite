import type { ProjectionOutcome } from "./projection.ts";
import type { Snapshot } from "./snapshot.ts";
import type { occupancy } from "./occupancy.ts";
import { planSpan } from "./replacement.ts";
import { pairProjection } from "./reduction.ts";
import type { CleanupReview } from "./vendor/application-policy.js";

type Reading = ReturnType<typeof occupancy>;
export type Phase = { tags: string; tokens: number; summaries: number };
const empty = () => ({ protected: 0, users: 0, summaries: 0, notes: 0, records: 0, retained: 0, work: 0, other: 0 });
export type Remaining = { tokens: number; parts: ReturnType<typeof empty>; adjustment: number };

/** Charge every surviving message exactly once, using projection ownership,
 * never marker-shaped text supplied by a user/tool. A folded group and a
 * summary have many owners, but only one effective contribution. */
export function inventory(s: Snapshot, p: ProjectionOutcome, meter: Reading, tokens: number) {
	const weights = meter.materialWeights(p);
	const summaries = new Map<string, number>();
	for (const blockId of p.appliedBlockIds) {
		for (const id of s.state.blocks.get(blockId)!.originalBlockIds) summaries.set(id, blockId);
	}
	const omitted = new Set(p.omittedEntries);
	const bySource = new Map<string, number>();
	const parts = empty();
	for (const [i, message] of p.messages.entries()) {
		const id = p.owners[i]?.[0];
		const size = weights[i];
		// A ready preview can contain both delivered notes and pending drafts.
		if (id && (s.state.notes.delivered.has(id) || s.state.notes.queued.has(id))) parts.notes += size;
		else if (!id || s.boundaryIds.has(id) || !s.visibleIds.has(id)) parts.other += size;
		else if (s.protectedIds.has(id)) parts.protected += size;
		else {
			if (summaries.has(id)) parts.summaries += size;
			else if (omitted.has(id)) {
				if (message.role === "assistant" && Array.isArray(message.content) &&
					message.content.some(c => c.type === "toolCall" || c.type === "thinking")) parts.retained += size;
				else parts.records += size;
			} else if (message.role === "user") parts.users += size;
			else parts.work += size;
			bySource.set(id, (bySource.get(id) ?? 0) + size);
		}
	}
	const adjustment = tokens - meter.fixed - Object.values(parts).reduce((n, v) => n + v, 0);
	return { remaining: { tokens, parts, adjustment }, bySource, summaries };
}

export function needsReview(review?: CleanupReview): review is CleanupReview {
	return !!review && review.phase !== "normal" && review.remaining > 0;
}

/** Suggest spans of the current branch, not promises that a stage has ended.
 * Prefer turn breaks. Join short adjacent turns or settled summaries, and
 * split long runs only at step boundaries. The ordinary replacement planner
 * has the last word about each proposed range, including hidden ordinals. */
export function phases(s: Snapshot, stock: ReturnType<typeof inventory>, review?: CleanupReview): Phase[] {
	if (!needsReview(review)) return [];
	const { bySource, summaries } = stock;
	const { pendingIds } = pairProjection(s);
	const reserved = new Set([...s.protectedIds, ...pendingIds]);
	// A correction can sit between two sources of one settled summary.
	// Keep it in place without cutting the summary into invalid halves.
	const corrections = new Set<string>();
	for (const blockId of new Set(summaries.values())) {
		const block = s.state.blocks.get(blockId)!;
		if (!bySource.has(block.originalBlockIds[0])) {
			for (const id of block.originalBlockIds) reserved.add(id);
		} else {
			for (const id of block.change?.span?.users ?? []) corrections.add(id);
		}
	}
	for (const b of s.state.blocks.values()) {
		if (!s.state.committedBlockIds.has(b.blockId) && !s.state.retiredBlockIds.has(b.blockId))
			for (const id of b.originalBlockIds) reserved.add(id);
	}
	const choices: Phase[] = [];
	// An editorial yield preference only. Small ranges remain valid tool inputs.
	const minimum = Math.min(2048, review.headroom);
	let first = 0, last = 0, tokens = 0, plain = false;
	const blocks = new Set<number>();
	function finish() {
		if (first && tokens >= minimum && (plain || blocks.size > 1)) {
			choices.push({ tags: "#" + first + (last === first ? "" : "-" + last), tokens, summaries: blocks.size });
		}
		first = last = tokens = 0;
		plain = false;
		blocks.clear();
	}
	for (const e of s.visible) {
		const { entryId: id, ordinal } = e;
		if (!ordinal || e.boundary || reserved.has(id)) {
			finish();
			continue;
		}
		const block = summaries.get(id);
		const user = !block && e.messages.some(m => m.role === "user");
		if (!block && corrections.has(id)) continue;
		const longTurn = s.turnByEntry.get(id) === s.currentTurn && e.startsStep && tokens >= review.headroom;
		if (first && (!block || !blocks.has(block)) && (ordinal - first > 10000 ||
			(plain && ((user && tokens >= minimum) || longTurn)))) finish();
		if (user) continue; // Preserved corrections do not count toward potential savings.
		first ||= ordinal;
		last = ordinal;
		tokens += bySource.get(id) ?? 0;
		if (block) blocks.add(block);
		else plain = true;
	}
	finish();
	const result: Phase[] = [];
	for (const choice of choices.sort((a, b) => b.tokens - a.tokens).slice(0, 6)) {
		try {
			const plan = planSpan(s, choice.tags, pendingIds);
			if (plan.ids.some(id => reserved.has(id))) continue;
			result.push(choice);
			if (result.length === 2) break;
		} catch {
			// Non-contiguous branch, partial block or split call: omit this suggestion.
		}
	}
	return result;
}

export function phaseHint(rows: Phase[], amounts: boolean, after: number, phase: string,
	prior: ReadonlyMap<string, { hint: string }>) {
	if (!rows.length) return;
	const key = "[phase review " + phase + "; ctx_compress tags " + rows.map(r => r.tags).join(" or ") + ";";
	// Reopening the Session resets the ephemeral review clock. Use only our
	// frozen headers (never a tool's output) to avoid repeating the same ranges.
	for (const row of prior.values()) if (row.hint.includes(key)) return;
	const sizes = amounts ? " after ready now ~" + after + "; material " + rows.map(r => "~" + r.tokens).join(" / ") +
		" before summary;" : "";
	return key + sizes + " choose a range instead of overlapping reductions. " +
		(rows.some(r => r.summaries > 1) ? "Merge settled summaries if useful. " : "") +
		"Only summarize finished work; preserve decisions, open issues and evidence tags. Inspect originals if needed.]";
}
