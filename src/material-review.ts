import type { HostView } from "./runtime.ts";
import type { Snapshot } from "./snapshot.ts";
import type { ProjectionOutcome } from "./projection.ts";
import type { occupancy } from "./occupancy.ts";
import { signedGoogleStep } from "./google-reasoning.ts";
import { signedGptStep, native } from "./reasoning.ts";
import { toolGroups, type StepMaterial } from "./vendor/step-feedback.js";
import { planMarks } from "./reduction.ts";
import { digest } from "./journal.ts";

/** A result mark is the only exclusion that can complete a remaining group.
 * Never treat a cut, a block or a Pair reservation as a spent result. */
export function resultIds(snapshot: Snapshot) {
	return new Set(snapshot.visible.flatMap(e =>
		e.messages.length === 1 && e.messages[0].role === "toolResult" ? [e.entryId] : []));
}

export function materialEvidence(snapshot: Snapshot, projection: ProjectionOutcome,
	meter: ReturnType<typeof occupancy>, view: HostView) {
	const { state } = snapshot;
	const omitted = new Set(state.applied.flatMap(t => t.kind === "message" ? [t.entryId] : []));
	const queued = new Set(state.pending.flatMap(t => t.kind === "message" ? [t.entryId] : []));
	const results = new Set([...resultIds(snapshot)].filter(id => omitted.has(id) || queued.has(id)));
	const steps = new Map<string, StepMaterial>();
	const reasoningSteps = new Set<string>();
	for (const [i, m] of projection.messages.entries()) {
		if (m.role !== "assistant" || m.stopReason !== "toolUse" || !Array.isArray(m.content)) continue;
		const id = projection.owners[i]?.[0];
		if (!id || omitted.has(id) || queued.has(id)) continue;
		const cost = meter.stepCost(m);
		const selective = !!cost.reasoning && !!view.feedbackModel && native(m, view.feedbackModel) &&
			(signedGoogleStep(m) || (!!snapshot.selective && signedGptStep(m)));
		if (cost.reasoning) reasoningSteps.add(id);
		steps.set(id, { ...cost, selective, pair: view.canCompress === true });
	}
	return { steps, reasoningSteps, results, omitted, queued };
}

export type MaterialRow = {
	tag: number;
	key: string;
	tools: string;
	arguments: number;
	reasoning: number;
	selective: boolean;
	commentary: boolean;
	results: number[];
	resultStates: ("open" | "queued" | "omitted")[];
	remaining: number[];
	omitted: number;
	queued: number;
};

/** Only show actions which would produce a new source-bound group proof.
 * Use the same planner for byte floors, compact signed steps and native identity. */
export function materialRows(s: Snapshot, evidence: ReturnType<typeof materialEvidence>,
	unavailable: ReadonlySet<string>, basis: string): MaterialRow[] {
	const { steps, reasoningSteps, queued, omitted, results } = evidence;
	const pendingReasoning = new Set(s.state.pending.flatMap(t => t.kind === "reasoning" ? [t.entryId] : []));
	const candidates = [...toolGroups(s.alignmentEntries)].flatMap(g => {
		const members = s.alignmentEntries.slice(g.start, g.start + 1 + g.order.length);
		const assistant = members[0], id = assistant.entryId;
		const cost = steps.get(id);
		if (!cost || !g.foldable || pendingReasoning.has(id) || g.calls.some(c => c.name === "ctx_reduce") ||
			members.some(e => unavailable.has(e.entryId) || s.protectedIds.has(e.entryId) || !s.visibleIds.has(e.entryId))) return [];
		return [{ members, id, cost, tools: g.calls.map(c => /^[a-zA-Z0-9_.:-]{1,64}$/.test(c.name) ? c.name : "tool") }];
	});
	const receipt = planMarks(candidates.map(({ id }) => ({
		label: id, target: { kind: "message", entryId: id },
	})), [], s, reasoningSteps);
	const eligible = new Set(receipt.accepted.flatMap(({ target }) =>
		target.kind === "message" && target.callGroup ? [target.entryId] : []));
	return candidates.filter(c => eligible.has(c.id)).map(({ members, cost, tools }) => {
		const tag = members[0].ordinal!;
		const content = members[0].messages[0].content;
		const commentary = Array.isArray(content) && content.some(p => p.type === "text" && !!p.text?.trim());
		const resultStates = members.slice(1).map(({ entryId }) =>
			omitted.has(entryId) ? "omitted" as const : queued.has(entryId) ? "queued" as const : "open" as const);
		const row = {
			tag, tools: tools.slice(0, 3).join(" + ") + (tools.length > 3 ? " + " + (tools.length - 3) + " more" : ""),
			commentary, arguments: cost.arguments, reasoning: cost.reasoning,
			selective: !!cost.selective, results: members.slice(1).map(e => e.ordinal!), resultStates,
			remaining: members.filter(e => !results.has(e.entryId)).map(e => e.ordinal!),
			omitted: resultStates.filter(state => state === "omitted").length,
			queued: resultStates.filter(state => state === "queued").length,
		};
		// The panel reads original Session messages while the action works on
		// Pi's canonical projection. A host context edit can separate the two.
		const originals = members.map(e => s.byId.get(e.entryId)?.message);
		return { ...row, key: digest([basis, row, originals]) };
	}).sort((a, b) => (b.arguments + b.reasoning) - (a.arguments + a.reasoning));
}
