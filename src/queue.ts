/**
 * Reduce queue accounting and trigger evaluation (docs/ctx-runtime-model.md §1, §5).
 *
 * Queued targets only count while they are still in the raw region: visible in the
 * request, not covered by an applied compaction block, and not inside the
 * protected tail. The survey uses local material sizes per raw entry.
 * Provider prompt deltas stay separate from reclaimable material.
 */

import type { DynamiteConfig } from "./config.ts";
import { cleanupRange } from "./vendor/application-policy.js";
import type { ReduceTargetRecord, TriggerCause } from "./store.ts";

/** Hard value until the queue accounting design lands. */
export const QUEUE_THRESHOLD_TOKENS = 30000;

/** Ceiling for percentage targets and window-based advice. */
export const MAX_TRIGGER_PERCENTAGE = 80;

/** A raw entry, just its signed reasoning, or a whole compaction block. */
export type QueueTarget = ReduceTargetRecord;

export type QueueItemState = {
	target: QueueTarget;
	tokens: number;
	countable: boolean;
	reason?: "gone" | "protected" | "covered" | "boundary" | "not-ready";
};

export type OccupancyThreshold =
	| { mode: "percentage"; percentage: number }
	| { mode: "tokens"; tokens: number };

/** The shared planner treats an optional window as authority to cap targets
 * at 80% and expedite ready work at 90%. Use its token-only mode when the
 * catalog window conflicts with the operator's fixed target. Keep the real
 * window for metering, status and transport. */
export function plannerWindow(threshold: OccupancyThreshold, window: number | undefined) {
	if (threshold.mode === "tokens" && window !== undefined &&
		threshold.tokens > Math.floor(window * (MAX_TRIGGER_PERCENTAGE / 100))) return undefined;
	return window;
}

/** Percentage shown against the current catalog window. Admission has its own limits. */
export function workingTargetTokens(threshold: OccupancyThreshold, window?: number) {
	if (threshold.mode === "tokens") return threshold.tokens;
	if (window && window > 0) return Math.floor(window * Math.min(threshold.percentage, MAX_TRIGGER_PERCENTAGE) / 100);
}

export function policyRange(config: Pick<DynamiteConfig, "threshold" | "cleanupGoalPercent">, window?: number) {
	return cleanupRange(workingTargetTokens(config.threshold, window), config.cleanupGoalPercent);
}

export function workingTargetLabel(threshold: OccupancyThreshold) {
	return threshold.mode === "tokens"
		? threshold.tokens.toLocaleString("en-US") + " tokens"
		: Math.min(threshold.percentage, MAX_TRIGGER_PERCENTAGE) + "% of window";
}

export type ContextUsageLike = {
	tokens?: number;
	percent?: number;
	contextWindow?: number;
};

/** Splits the pending queue into countable (raw region) and inert items. */
export function surveyQueue(input: {
	pending: readonly QueueTarget[];
	visibleIds: ReadonlySet<string>;
	protectedIds: ReadonlySet<string>;
	/** Host summary boundaries: opaque material, never reduced (§7.2). */
	boundaryIds: ReadonlySet<string>;
	/** Raw entries replaced by an applied compaction block. */
	coveredIds: ReadonlySet<string>;
	/** Estimated tokens per visible raw entry id. */
	tokensByEntry: ReadonlyMap<string, number>;
	/** Separate from message credit. Missing means replay is suspended on this route. */
	reasoningByEntry?: ReadonlyMap<string, number>;
	noteTokens?: (id: string) => number | undefined;
	/** Blocks that exist and passed verification. */
	availableBlockIds: ReadonlySet<number>;
	reducedBlockIds: ReadonlySet<number>;
}): { items: QueueItemState[]; queuedTokens: number } {
	const items: QueueItemState[] = [];
	let queuedTokens = 0;

	for (const target of input.pending) {
		if (target.kind === "write") {
			const tokens = input.noteTokens?.(target.entryId);
			items.push({ target, tokens: tokens ?? 0, countable: tokens !== undefined,
				reason: tokens === undefined ? "gone" : undefined });
			queuedTokens += tokens ?? 0;
			continue;
		}
		if (target.kind === "block") {
			const ready =
				input.availableBlockIds.has(target.blockId) &&
				!input.reducedBlockIds.has(target.blockId);
			items.push({
				target,
				tokens: 0,
				countable: ready,
				reason: ready ? undefined : "not-ready",
			});
			continue;
		}
		const entryId = target.entryId;
		if (!input.visibleIds.has(entryId)) {
			items.push({ target, tokens: 0, countable: false, reason: "gone" });
			continue;
		}
		if (input.boundaryIds.has(entryId)) {
			items.push({ target, tokens: 0, countable: false, reason: "boundary" });
			continue;
		}
		if (input.protectedIds.has(entryId)) {
			items.push({ target, tokens: 0, countable: false, reason: "protected" });
			continue;
		}
		if (input.coveredIds.has(entryId)) {
			items.push({ target, tokens: 0, countable: false, reason: "covered" });
			continue;
		}
		const partial = target.kind === "reasoning" && input.reasoningByEntry;
		if (partial && !partial.has(entryId)) {
			items.push({ target, tokens: 0, countable: false, reason: "not-ready" });
			continue;
		}
		const tokens = (partial || input.tokensByEntry).get(entryId) ?? 0;
		queuedTokens += tokens;
		items.push({ target, tokens, countable: true });
	}

	return { items, queuedTokens };
}

export type TriggerDecision =
	| {
			trigger: true;
			cause: TriggerCause;
			details: { occupancy?: string; queuedTokens: number };
	  }
	| {
			trigger: false;
			reason: string;
			details: { occupancy?: string; queuedTokens: number };
	  };

function occupancyState(
	usage: ContextUsageLike | undefined,
	threshold: OccupancyThreshold,
): { fired?: boolean; description: string } {
	if (!usage) return { description: "usage unavailable" };
	const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
	const window = valid(usage.contextWindow) && usage.contextWindow > 0 ? usage.contextWindow : undefined;
	const used = valid(usage.tokens) ? usage.tokens :
		window && valid(usage.percent) ? Math.round(window * usage.percent / 100) : undefined;
	const percent = valid(usage.percent) ? usage.percent :
		window && used !== undefined ? 100 * used / window : undefined;

	if (threshold.mode === "percentage") {
		const limit = Math.min(threshold.percentage, MAX_TRIGGER_PERCENTAGE);
		if (percent === undefined)
			return {
				description: `percent unavailable (limit ${limit}%)`,
			};
		return {
			fired: percent >= limit,
			description: `${percent.toFixed(1)}% / ${limit}%`,
		};
	}

	const limit = threshold.tokens;
	if (used === undefined)
		return { description: `tokens unavailable (limit ${limit})` };
	return { fired: used >= limit, description: `${used} / ${limit} tokens` };
}

/**
 * Stateless occupancy check. Queue volume is a fallback for unavailable usage.
 * The request planner also considers trend, projection differences and retries.
 */
export function evaluateTrigger(input: {
	usage: ContextUsageLike | undefined;
	occupancy: OccupancyThreshold;
	queuedTokens: number;
	queueThresholdTokens?: number;
}): TriggerDecision {
	const queueThreshold = input.queueThresholdTokens ?? QUEUE_THRESHOLD_TOKENS;
	const occupancy = occupancyState(input.usage, input.occupancy);
	if (occupancy.fired) {
		return {
			trigger: true,
			cause: "occupancy",
			details: {
				occupancy: occupancy.description,
				queuedTokens: input.queuedTokens,
			},
		};
	}
	if (occupancy.fired === undefined && input.queuedTokens >= queueThreshold) {
		return {
			trigger: true,
			cause: "reduce-threshold",
			details: {
				occupancy: occupancy.description,
				queuedTokens: input.queuedTokens,
			},
		};
	}
	return {
		trigger: false,
		reason: `occupancy ${occupancy.description}; queued ${input.queuedTokens} tokens`,
		details: {
			occupancy: occupancy.description,
			queuedTokens: input.queuedTokens,
		},
	};
}

/** Targets a trigger would apply: countable raw entries plus ready block deletions. */
export function selectTriggerTargets(
	items: readonly QueueItemState[],
): QueueTarget[] {
	const targets: QueueTarget[] = [];
	for (const item of items) {
		if (item.countable) targets.push(item.target);
	}
	return targets;
}
