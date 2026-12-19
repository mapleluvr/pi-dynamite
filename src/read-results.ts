// A refusal is a control response, never a partial document or plan.
// Keep successful pages unchanged: their exact JSON is already budgeted.
export function refusal(reason: string, hint: string, tokenLimit?: number) {
	return { ok: false as const, reason, hint, tokenLimit };
}

export type ReadProfile = { countText?: (text: string) => number | undefined; empirical?: boolean };

// Include escapes, metadata and the token count itself. The fallback matches
// the standalone context reader when the route has no usable counter.
export function measureRead<T extends object>(value: T, profile: ReadProfile) {
	let fallback = !profile.countText;
	const page = { ...value, tokenCount: 0, estimated: fallback || !!profile.empirical };
	for (let n = 0; n < 8; n++) {
		const json = JSON.stringify(page);
		let size;
		if (!fallback) {
			try { size = profile.countText!(json); } catch { /* retry as an estimate */ }
			if (!size || !Number.isSafeInteger(size) || size < 0) {
				fallback = page.estimated = true;
				continue;
			}
		} else {
			let units = 0;
			for (const c of json) units += c.charCodeAt(0) < 128 ? 1 : 4;
			size = Math.ceil(units / 4);
		}
		if (page.tokenCount === size) return page;
		page.tokenCount = size;
	}
	throw Error("Unstable token counter; retry with a different reading budget");
}

export function forecastPage<T extends object>(value: T, limit: number, profile: ReadProfile) {
	const page = measureRead(value, profile);
	if (page.tokenCount <= limit) return page;
	return {
		...refusal("insufficient_budget", "Raise tokenLimit or omit it for the complete forecast.", limit),
		requiredTokens: page.tokenCount, estimated: page.estimated,
	};
}

// The pinned standalone reader exposes plain Errors. Translate only its known
// caller-actionable cases at the read boundary. Never echo input or turn an
// unknown exception (including an index invariant failure) into a miss.
const tooSmall = "Reading budget too small; raise tokenLimit or the character limit, or narrow the query";
const searchOutcomes = new Map([
	[tooSmall, "insufficient_budget"],
	["Invalid search query", "invalid_request"],
	["Cannot fit search anchor into a first page; narrow the query", "insufficient_budget"],
	["Stale query cursor; repeat the search", "stale_cursor"],
	["Stale or foreign query cursor", "stale_cursor"],
	["Query cursor exhausted; narrow the query", "cursor_exhausted"],
]);
// Search resolves its own anchors. A mismatch there indicates an index
// problem; only direct expansion accepts a caller-provided source or offset.
const expansionOutcomes = new Map([
	[tooSmall, "insufficient_budget"],
	["Invalid expansion offset", "invalid_offset"],
	["Expansion offset splits a Unicode code point", "invalid_offset"],
	["Unknown or ambiguous tag; search again", "source_unavailable"],
	["Source no longer available; search again", "source_unavailable"],
	["Source version changed or unavailable", "source_unavailable"],
	["Field version changed; search again", "source_unavailable"],
	["Field unavailable; search for the original source", "source_unavailable"],
	["unknown key; use /result for the whole text", "source_unavailable"],
	["invalid JSON Pointer", "invalid_request"],
	["Invalid field identity; locate by tag again", "invalid_request"],
	["Use tag or id + version, not both", "invalid_request"],
	["Supply id + version or a current tag", "invalid_request"],
]);

export function queryOutcome(kind: "search" | "expand", args: { tokenLimit?: number; cursor?: string }, read: () => object) {
	try {
		return read();
	} catch (error) {
		if (!(error instanceof Error) || error.constructor !== Error) throw error;
		// Indexes are disposable. A prior cursor can arrive before the first
		// search after restart. Without a cursor, an unindexed scope is a fault.
		const cold = kind === "search" && args.cursor && error.message === "Retrieval scope not indexed";
		const outcomes = kind === "search" ? searchOutcomes : expansionOutcomes;
		const reason = cold ? "stale_cursor" : outcomes.get(error.message);
		if (!reason) throw error;
		const hint = reason === "stale_cursor" ? "Repeat the search without cursor."
			: reason === "invalid_offset" ? "Use a returned offset or restart at 0."
			: error.message === "Invalid search query" ? "Use a nonblank query of at most 2048 UTF-16 units."
			: error.message;
		const miss = refusal(reason, hint, reason === "insufficient_budget" ? args.tokenLimit : undefined);
		// Legacy expansion loops stop at null. No evidence or EOF claim.
		return kind === "expand" ? { ...miss, complete:false, nextOffset:null } : miss;
	}
}
