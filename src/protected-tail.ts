/**
 * Protected tail computation.
 *
 * The tail is protected by two independent conditions; satisfying either one is
 * enough (docs/ctx-runtime-model.md §4):
 *
 *   last N steps   ||   last M tokens
 *
 * A step is one agentic unit — an assistant response plus the tool results it
 * asked for — and starts where the host allows a cut (`isStepStartEntry` in
 * entries.ts, mirroring the host's `findValidCutPoints`): at a user-like message
 * or at an assistant message, never at a tool result. The caller computes that
 * flag once and this module only walks it; the newest (possibly incomplete) step
 * counts as one step.
 */

export type ProtectedConfig = { steps: number; tokens: number };

/** The step rule must protect more than the newest step (see `DEFAULT_PROTECTED_TAIL`). */
export const MIN_PROTECTED_STEPS = 2;

export type ProtectedEntry = {
	entryId: string;
	/** Step boundary for this entry (`isStepStartEntry`). */
	startsStep: boolean;
	/** Tokens this entry contributes to the request (real billing when known). */
	tokens: number;
};

export type ProtectedResult = {
	/** Entry ids inside the protected tail. */
	ids: Set<string>;
	/** Entry id where the protected region starts, when any. */
	boundaryEntryId?: string;
	/** Tokens accumulated inside the protected region. */
	tokens: number;
	/** Steps counted inside the protected region. */
	steps: number;
};

/**
 * A step is the smallest compressible unit, so protecting steps never splits a
 * tool call from its results. The floor is two steps: the newest step is the one
 * that can still be incomplete (an assistant tool call whose results are being
 * written), and keeping a second, complete step raw keeps the trailing exchange
 * literal — flattened into summary text it could orphan a tool result.
 */
export const DEFAULT_PROTECTED_TAIL: ProtectedConfig = {
	steps: 5,
	tokens: 10000,
};

/** Clamps a config so the tail can never protect less than the floor. */
export function normalizeProtectedTail(
	config: ProtectedConfig,
): ProtectedConfig {
	return {
		steps: Math.max(MIN_PROTECTED_STEPS, Math.floor(config.steps)),
		tokens: Math.max(0, Math.floor(config.tokens)),
	};
}

/**
 * Walks entries newest → oldest and marks everything reachable while either
 * condition still holds.
 */
export function computeProtectedTail(
	entries: readonly ProtectedEntry[],
	config: ProtectedConfig,
): ProtectedResult {
	const limit = normalizeProtectedTail(config);
	const ids = new Set<string>();
	let tokens = 0;
	let steps = 0;
	let boundaryEntryId: string | undefined;

	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];

		// The entry is protected when either rule still holds before it starts.
		const protectedByTokens = tokens < limit.tokens;
		const protectedBySteps = steps < limit.steps;
		if (!protectedByTokens && !protectedBySteps) break;

		ids.add(entry.entryId);
		boundaryEntryId = entry.entryId;
		tokens += entry.tokens;
		if (entry.startsStep) steps += 1;
	}

	return { ids, boundaryEntryId, tokens, steps };
}

/** True when any of the given entry ids is inside the protected tail. */
export function intersectsProtected(
	entryIds: readonly string[],
	protectedIds: ReadonlySet<string>,
): boolean {
	return entryIds.some((id) => protectedIds.has(id));
}
