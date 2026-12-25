import { protocol, wireScope } from "./protocol.ts";
import { counters } from "./calibration.ts";
import { routeKey } from "./feedback.ts";
import { digest } from "./journal.ts";
import { signature } from "./occupancy.ts";
import { ancestorIds, type EntryLike } from "./entries.ts";
import type { HostView } from "./runtime.ts";
import type { Admission, StoreRecord } from "./store.ts";
import { responses } from "./transcript.ts";

export type OutputBudget = {
	limit?: number;
	trend: number[];
	outcome: Admission["outcome"];
	projected?: number;
	reported?: number;
	implied?: number;
	floor?: boolean;
	cleanup?: "waiting" | "reported" | "confirmed";
	signal: "observed" | "fitted" | "capacity" | "mismatch" | "refresh";
};

// Pi 1.10's simple-options clamp below the 32,768 plateau. At the
// Responses floor this only gives a lower bound, and an explicit caller
// cap can produce the same observation. Never feed it into accounting.
const reserve = 4096, plateau = 32768;

/** Keep ordinary full-budget requests off the history scan on the sending path. */
export function canInferInput(api: string, window: number, max: number, limit?: number): limit is number {
	return responses(api) && limit !== undefined && limit >= 16 &&
		limit < Math.min(max, plateau) && window > reserve + limit;
}

export function outputBudget(records: readonly StoreRecord[], byId: ReadonlyMap<string, EntryLike>,
	leaf: string | null, view: HostView): OutputBudget | undefined {
	const model = view.feedbackModel;
	if (!model || !records.length) return;
	const route = routeKey(model), endpoint = digest(wireScope(view.endpoint, model));
	const path = ancestorIds(byId, leaf);
	const child = new Map<string | null, EntryLike>();
	for (const id of path) {
		const entry = byId.get(id);
		if (entry) child.set(entry.parentId ?? null, entry);
	}
	const attempts: Admission[] = [];
	const seen = new Set<string>();
	// Read back from the latest attempt. A cursor in its own preparation
	// batch follows the prepared admission and precedes the eventual reply.
	let cleanup = false, refreshed = false, reported: number | undefined;
	let priorSample = false, fellToFloor = false;
	let followingLimit: number | undefined;
	for (let i = records.length - 1; i >= 0; i--) {
		const row = records[i];
		if (row.type === "dynamite-header" || (row.atHostEntryId && !path.has(row.atHostEntryId))) continue;
		if (row.type === "cursor" || row.type === "cut") {
			cleanup = true;
			if (attempts.length >= 3) break;
		}
		if (row.type !== "admission" || seen.has(row.request)) continue;
		seen.add(row.request);
		if (row.route !== route || row.endpointHash !== endpoint) break;
		if (attempts.length >= 3 && cleanup) break;
		// Only the most recent three limits are displayed. Continue to the
		// cleanup boundary for its refresh state and a sustained floor.
		if (attempts.length >= 3 && refreshed && followingLimit !== 16) continue;
		const reply = child.get(row.atHostEntryId)?.message;
		if (row.outcome === "sent" && row.meter && (!reply || signature(reply) !== row.meter.reply)) continue;
		if (!cleanup && !row.budget?.fitted && followingLimit === 16 && row.outputLimit && row.outputLimit > 16)
			fellToFloor = true;
		followingLimit = row.budget?.fitted ? undefined : row.outputLimit;
		if (row.outcome === "sent" && row.reportedInput && !cleanup && reply?.role === "assistant" &&
			reply.provider === model.provider && reply.model === model.model && reply.api === model.api &&
			counters(reply.usage)?.prompt === row.reportedInput) {
			reported ??= row.reportedInput;
			if (row.meter?.calibration.raw) {
				refreshed = true;
				if (attempts.length) priorSample = true;
			}
		}
		if (attempts.length < 3) attempts.push(row);
	}
	const [last, previous] = attempts;
	if (!last) return;
	const { outputLimit: limit, budget } = last;
	const window = budget?.window ?? view.contextWindow, max = budget?.max ?? view.maxTokens;
	const trend = attempts.flatMap(a => a.outputLimit ? [a.outputLimit] : []).reverse();
	const out: OutputBudget = {
		outcome: last.outcome, trend, limit, projected: budget?.projected, reported,
		cleanup: cleanup ? refreshed ? "confirmed" : reported ? "reported" : "waiting" : undefined,
		signal: budget?.fitted ? "fitted" : "observed",
	};
	if (budget?.fitted || !window || !max || !canInferInput(protocol(model), window, max, limit)) return out;
	out.floor = limit === 16;
	out.implied = window - reserve - limit;
	if (!reported || last.outcome === "unknown" || last.outcome === "rejected") return out;
	// The last observation can still describe the old projection on the first
	// request after an upgrade. Wait for evidence from the smaller projection.
	if (last.outcome === "prepared" && out.projected !== undefined && reported - out.projected >= plateau &&
		Math.abs(out.implied - reported) < reserve) out.signal = "refresh";
	else if (limit <= reserve && reported >= window - 2 * reserve && reported <= window) out.signal = "capacity";
	else if (cleanup && priorSample && previous?.outputLimit && !previous.budget?.fitted &&
		(limit < previous.outputLimit || (out.floor && fellToFloor)) && max >= plateau &&
		// A large fresh read may already account for the gap since the last reply.
		out.implied - Math.max(reported, out.projected ?? 0) >= plateau)
		out.signal = "mismatch";
	return out;
}

const n = (value: number) => value.toLocaleString("en-US");
export function budgetLabel(b: OutputBudget) {
	return (b.limit ? n(b.limit) : "unspecified") +
		(b.signal === "capacity" ? " · near capacity" : b.signal === "mismatch" ? " · check gap" :
			b.signal === "refresh" ? " · awaiting Usage" : b.signal === "fitted" ? " · retry fit" : "");
}

export function budgetAdvice(b: OutputBudget) {
	if (b.signal === "capacity")
		return "Recent input near capacity. Review completed history and ready changes in /dynamite before more large reads.";
	if (b.signal === "mismatch")
		return "Limit falling despite room after cleanup. Check explicit caps and context extensions. Reopen only after checking running tasks.";
	if (b.cleanup === "waiting" || b.signal === "refresh") return "Awaiting fresh Usage. The current projection can be smaller before Pi refreshes its budget.";
	return "Last request limit. Pi, the caller or a provider retry may constrain output.";
}

export function budgetReport(b?: OutputBudget) {
	if (!b) return;
	const lines = ["output budget (" + b.outcome + "): " + budgetLabel(b)];
	if (b.trend.length > 1) lines.push("recent limits: " + b.trend.map(n).join(" → "));
	if (b.cleanup) lines.push("usage after cleanup: " + b.cleanup);
	if (b.reported) lines.push("recent reported input: " + n(b.reported));
	if (b.projected !== undefined) lines.push("working projection at preparation: ~" + n(b.projected));
	if (b.implied !== undefined) {
		const gap = b.projected === undefined ? undefined : b.implied - b.projected;
		lines.push("if Pi 1.10 window-limited: input " + (b.floor ? "at least " : "~") + n(b.implied) +
			(gap === undefined ? "" : " · vs projection " + (b.floor ? "≥ " : "") + n(gap)) + " (check explicit caps)");
	}
	return [...lines, budgetAdvice(b)].join("\n");
}
