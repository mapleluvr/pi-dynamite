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
		pending: state.pending.filter(t => t.kind === "message" || t.kind === "block"),
		applied: state.applied.filter(t => t.kind === "message" || t.kind === "block"),
	};
}

// Scheduling, receipt labels and temporary edit exclusion use entry identity.
export function entryTarget(t: ReduceTargetRecord) {
	return t.kind === "reasoning" || t.kind === "write" ? { kind: "message" as const, entryId: t.entryId } : t;
}

export function reductionText(result: QueueResult, invalid: string[]) {
	return render({ ...result, accepted: result.accepted.map(i => ({ label: i.label, target: entryTarget(i.target) })) }, invalid);
}

function pairSnapshot(s: Snapshot) {
	// Keep result marks as a separate, authoritative overlay. Pending
	// reasoning and whole Assistant marks still reserve the interaction.
	return { ...s, composeResults: true, state: { ...s.state, pending: s.state.pending.map(entryTarget),
		applied: wholeMarks(s.state).applied } };
}
export const pairProjection = (s: Snapshot) => projectPairs(pairSnapshot(s));
export const pairView = (s: Snapshot) => viewPairs(pairSnapshot(s));

export function planMarks(items: Item[], rejected: QueueResult["rejected"], snapshot: Snapshot): QueueResult {
	const { state, protectedIds, alignmentEntries } = snapshot;
	const full = items.flatMap(({ label, target }) => target.kind === "reasoning" || target.kind === "write" ? [] : [{ label, target }]);
	const receipt: QueueResult = planReduction(full, rejected, wholeMarks(state), protectedIds, alignmentEntries);
	if (full.length === items.length) return receipt;
	// On a GPT Selective route, #N can leave the native reasoning in
	// place. Only an explicit Reasoning:N consumes the removal intent.
	const ids = (targets: ReduceTargetRecord[]) => new Set(targets.flatMap(t =>
		t.kind === "block" || (snapshot.selective && t.kind === "message") ? [] : [t.entryId]));
	const queued = ids([...state.pending, ...full.map(i => i.target)]);
	const applied = ids(state.applied);
	for (const item of items) {
		const { label, target } = item;
		if (target.kind === "write") {
			if (applied.has(target.entryId) || queued.has(target.entryId))
				(receipt.unchanged ??= []).push({ label, state: applied.has(target.entryId) ? "applied" : "queued" });
			else { queued.add(target.entryId); receipt.accepted.push(item); }
			continue;
		}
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
