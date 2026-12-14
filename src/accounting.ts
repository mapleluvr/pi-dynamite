/**
 * Internal accounting for windows and triggers (docs/ctx-runtime-model.md §6).
 * A billed group can include changed projections and protocol overhead. Its
 * per-entry shares use local weights. Model-facing hints are computed separately.
 */

import type { MessageLike } from "./entries.ts";
import { estimateMessageTokens, type TokenEstimator } from "./tokenizer.ts";

/** Provider usage as it appears on an assistant message. */
export type UsageLike = {
	input?: number;
	cacheRead?: number;
	cacheWrite?: number;
	output?: number;
} & Record<string, unknown>;

/**
 * Prompt tokens the provider billed: the whole request it answered
 * (`input + cacheRead + cacheWrite`).
 */
export function billedPromptTokens(usage: unknown): number | undefined {
	if (!usage || typeof usage !== "object") return undefined;
	const record = usage as UsageLike;
	const parts = [record.input, record.cacheRead, record.cacheWrite];
	if (!parts.some((part) => typeof part === "number")) return undefined;
	return parts.reduce<number>(
		(total, part) => total + (typeof part === "number" ? part : 0),
		0,
	);
}

export type TokenAccounting = {
	/** Per-entry estimates, using billed group totals where available. */
	tokensByEntry: Map<string, number>;
	/** Entries whose number came from a billed group. */
	measuredEntries: number;
	/** Entries that fell back to the estimator. */
	estimatedEntries: number;
	/** Prompt drops or a new provider/model/API start a new phase. */
	phaseResets: number;
	/** New work billed since the last phase boundary. */
	newWorkTokens: number;
	/** Largest prompt in the current phase (occupancy high-water mark). */
	phasePeakTokens: number;
	/** Prompt of the newest measured step — what is really in context now. */
	lastPromptTokens?: number;
};

export type AccountingEntry = {
	entryId: string;
	messages: readonly MessageLike[];
};

/**
 * Attributes one measured group cost across its entries, proportional to the
 * estimator, so a group of several entries gets a sane split while the total
 * stays exactly what the provider billed. A group with no estimated weight (all
 * empty text) charges its last entry, so no measured token is lost.
 */
function attribute(
	group: readonly AccountingEntry[],
	delta: number,
	weights: ReadonlyMap<string, number>,
	into: Map<string, number>,
): void {
	let totalWeight = 0;
	for (const entry of group) totalWeight += weights.get(entry.entryId) ?? 0;
	if (totalWeight <= 0) {
		const last = group.at(-1);
		if (last) into.set(last.entryId, (into.get(last.entryId) ?? 0) + delta);
		return;
	}
	let assigned = 0;
	for (const entry of group) {
		const share = Math.round(
			(delta * (weights.get(entry.entryId) ?? 0)) / totalWeight,
		);
		assigned += share;
		into.set(entry.entryId, (into.get(entry.entryId) ?? 0) + share);
	}
	// Rounding leftovers go to the last entry: the group total must not drift.
	const last = group.at(-1);
	if (last && assigned !== delta)
		into.set(last.entryId, (into.get(last.entryId) ?? 0) + (delta - assigned));
}

/**
 * Billed-differential accounting over the context-order entries.
 */
export function accountTokens(input: {
	entries: readonly AccountingEntry[];
	estimate?: TokenEstimator;
}): TokenAccounting {
	const estimate = input.estimate ?? estimateMessageTokens;
	const tokensByEntry = new Map<string, number>();
	const weights = new Map<string, number>();
	for (const entry of input.entries) {
		let weight = 0;
		for (const message of entry.messages) weight += estimate(message);
		weights.set(entry.entryId, weight);
	}

	const measured = new Set<string>();
	let phaseResets = 0;
	let newWorkTokens = 0;
	let phasePeakTokens = 0;
	let lastPromptTokens: number | undefined;
	let previousPrompt: number | undefined;
	let previousRoute: string | undefined;
	// Entries whose content will be part of the *next* measured delta: the
	// previous measurement entry (its own tool calls enter the following call) plus
	// every entry after it.
	let pending: AccountingEntry[] = [];

	for (const entry of input.entries) {
		// Even an unmetered B between two A requests breaks the A-to-A delta.
		let prompt: number | undefined;
		for (const message of entry.messages) {
			if (message.role !== "assistant") continue;
			const route = JSON.stringify([message.provider, message.model, message.api]);
			if (previousPrompt !== undefined && route !== previousRoute) {
				previousPrompt = lastPromptTokens = undefined;
				phaseResets++;
				newWorkTokens = phasePeakTokens = 0;
				pending = [];
			}
			previousRoute = route;
			prompt = billedPromptTokens(message.usage);
			if (prompt !== undefined) break;
		}
		if (prompt === undefined) {
			pending.push(entry);
			continue;
		}
		if (previousPrompt === undefined) {
			// First measurement establishes the baseline for this route.
		} else if (prompt >= previousPrompt) {
			const delta = prompt - previousPrompt;
			attribute(pending, delta, weights, tokensByEntry);
			for (const member of pending) measured.add(member.entryId);
			newWorkTokens += delta;
		} else {
			// A projection change can also start a new phase.
			phaseResets += 1;
			newWorkTokens = 0;
			phasePeakTokens = prompt;
		}

		previousPrompt = prompt;
		lastPromptTokens = prompt;
		phasePeakTokens = Math.max(phasePeakTokens, prompt);
		pending = [entry];
	}

	// Measured entries keep their billed number; everything else falls back.
	let estimatedEntries = 0;
	for (const entry of input.entries) {
		if (measured.has(entry.entryId)) continue;
		tokensByEntry.set(entry.entryId, weights.get(entry.entryId) ?? 0);
		estimatedEntries += 1;
	}

	return {
		tokensByEntry,
		measuredEntries: measured.size,
		estimatedEntries,
		phaseResets,
		newWorkTokens,
		phasePeakTokens,
		lastPromptTokens,
	};
}
