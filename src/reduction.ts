/** Adapt partial marks to the shared whole-entry planners. Reasoning alone
 * never claims a group proof or hides the Assistant from the reader. */
import type { ReduceTargetRecord, StoreState } from "./store.ts";
import type { Snapshot } from "./snapshot.ts";
import { pairProjection as projectPairs, pairView as viewPairs } from "./vendor/tool-pairs.js";
import { planReduction, reductionText as render, type ReductionReceipt } from "./vendor/step-feedback.js";

type Item = { label: string; target: ReduceTargetRecord };
export type QueueResult = Omit<ReductionReceipt, "accepted"> & { accepted: Item[] };

export function wholeMarks(state: StoreState) {
	return {
		pending: state.pending.filter(t => t.kind !== "reasoning"),
		applied: state.applied.filter(t => t.kind !== "reasoning"),
	};
}

// Scheduling, receipt labels and temporary edit exclusion use entry identity.
export function entryTarget(t: ReduceTargetRecord) {
	return t.kind === "reasoning" ? { kind: "message" as const, entryId: t.entryId } : t;
}

export function reductionText(result: QueueResult, invalid: string[]) {
	return render({ ...result, accepted: result.accepted.map(i => ({ label: i.label, target: entryTarget(i.target) })) }, invalid);
}

function pairSnapshot(s: Snapshot) {
	// Keep result marks as a separate, authoritative overlay. Pending
	// reasoning and whole Assistant marks still reserve the interaction.
	return { ...s, composeResults: true, state: { ...s.state, pending: s.state.pending.map(entryTarget),
		applied: s.state.applied.filter(t => t.kind !== "reasoning") } };
}
export const pairProjection = (s: Snapshot) => projectPairs(pairSnapshot(s));
export const pairView = (s: Snapshot) => viewPairs(pairSnapshot(s));

export function planMarks(items: Item[], rejected: QueueResult["rejected"], snapshot: Snapshot,
	reasoningSteps?: ReadonlySet<string>): QueueResult {
	const { state, protectedIds, alignmentEntries } = snapshot;
	const full = items.flatMap(({ label, target }) => target.kind === "reasoning" ? [] : [{ label, target }]);
	const receipt: QueueResult = planReduction(full, rejected, wholeMarks(state), protectedIds, alignmentEntries, reasoningSteps);
	if (full.length === items.length) return receipt;
	// On a GPT Selective route, #N can leave the native reasoning in
	// place. Only an explicit Reasoning:N consumes the removal intent.
	const ids = (targets: ReduceTargetRecord[]) => new Set(targets.flatMap(t =>
		t.kind === "block" || (snapshot.selective && t.kind === "message") ? [] : [t.entryId]));
	const queued = ids([...state.pending, ...full.map(i => i.target)]);
	const applied = ids(state.applied);
	for (const item of items) {
		const { label, target } = item;
		if (target.kind !== "reasoning") continue;
		const id = target.entryId;
		if (applied.has(id) || queued.has(id)) {
			(receipt.unchanged ??= []).push({ label, state: applied.has(id) ? "applied" : "queued" });
			continue;
		}
		queued.add(id);
		receipt.accepted.push(item);
		if (protectedIds.has(id)) (receipt.protectedLabels ??= []).push(label);
	}
	return receipt;
}
