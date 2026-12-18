/**
 * Tag syntax shared by `/ctx-reduce` and the model-side reduce tool.
 *
 * Supported addresses:
 *   `#N`              raw message blocks, N = host entry ordinal (see entries.ts)
 *   `Reasoning:N`     reasoning only, on an eligible signed call step at #N
 *   `Compaction:N`    finished compaction blocks, N = blockId
 *   `Write:<uuid>`     one applied Agent note
 *
 * Ranges expand over the numbering space (`3-5` = 3,4,5); a compaction block is
 * an atomic unit and has no in-text range. See docs/ctx-runtime-model.md.
 */

export type TagTarget =
	| { kind: "write"; entryId: string }
	| { kind: "message"; ordinal: number }
	| { kind: "reasoning"; ordinal: number }
	| { kind: "block"; blockId: number };

export type ParsedTags = {
	targets: TagTarget[];
	/** Input fragments that could not be parsed. */
	invalid: string[];
};

const COMPACTION_PREFIX = "compaction:";

function parseSpace(
	space: Exclude<TagTarget["kind"], "write">,
	range: { from: number; to: number },
	targets: TagTarget[],
): void {
	for (let value = range.from; value <= range.to; value += 1) {
		if (!Number.isSafeInteger(value)) return;
		if (space !== "block") targets.push({ kind: space, ordinal: value });
		else targets.push({ kind: "block", blockId: value });
	}
}

function parseFragment(fragment: string, targets: TagTarget[]): boolean {
	const trimmed = fragment.trim();
	if (!trimmed) return false;

	let space: TagTarget["kind"] = "message";
	let body = trimmed;
	const lower = trimmed.toLowerCase();
	if (/^write:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(lower)) {
		targets.push({ kind: "write", entryId: "Write:" + lower.slice(6) });
		return true;
	}
	if (lower.startsWith(COMPACTION_PREFIX)) {
		space = "block";
		body = trimmed.slice(COMPACTION_PREFIX.length).trim();
	} else if (lower.startsWith("reasoning:")) {
		space = "reasoning";
		body = trimmed.slice("reasoning:".length).trim();
	} else if (trimmed.startsWith("#")) {
		body = trimmed.slice(1).trim();
	}
	if (!body) return false;

	const rangeMatch = /^(\d+)\s*(?:-|\.\.)\s*(\d+)$/.exec(body);
	if (rangeMatch) {
		const from = Number(rangeMatch[1]);
		const to = Number(rangeMatch[2]);
		if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || from > to) return false;
		if (to - from > 10000) return false;
		parseSpace(space, { from, to }, targets);
		return true;
	}
	const single = /^(\d+)$/.exec(body);
	if (!single) return false;
	const value = Number(single[1]);
	if (!Number.isSafeInteger(value) || value < 1) return false;
	parseSpace(space, { from: value, to: value }, targets);
	return true;
}

/**
 * Parses a comma/space separated tag list. Fragments are separated by commas,
 * semicolons or whitespace so both `/ctx-reduce 3-5,8` and `3 5 Compaction:2`
 * work. Duplicates collapse; ordering follows first appearance.
 * Optional endpoints distinguish explicit targets from range interiors.
 */
export function parseTags(input: string, endpoints?: Set<number>): ParsedTags {
	const targets: TagTarget[] = [];
	const invalid: string[] = [];
	const seen = new Set<string>();
	// Keep the qualifier attached; a stray space must never turn a partial
	// mark into permission to remove the entire Assistant message.
	const fragments = input
		.replace(/(^|[\s,;])reasoning\s*:\s*#?\s*(?=\d)/gi, "$1Reasoning:")
		.replace(/(^|[\s,;])(Reasoning:\d+)\s*(-|\.\.)\s*#?\s*(?=\d)/g, "$1$2$3")
		.trim()
		.split(/[\s,;]+/)
		.filter((fragment) => fragment.length > 0);

	for (const fragment of fragments) {
		const parsed: TagTarget[] = [];
		if (!parseFragment(fragment, parsed)) {
			invalid.push(fragment);
			continue;
		}
		if (endpoints) for (const t of [parsed[0], parsed.at(-1)])
			if (t?.kind === "message") endpoints.add(t.ordinal);
		for (const target of parsed) {
			const key = formatTarget(target);
			if (seen.has(key)) continue;
			seen.add(key);
			targets.push(target);
		}
	}
	return { targets, invalid };
}

export function formatTarget(target: TagTarget): string {
	if (target.kind === "write") return target.entryId;
	if (target.kind === "block") return `Compaction:${target.blockId}`;
	return target.kind === "reasoning" ? `Reasoning:${target.ordinal}` : `#${target.ordinal}`;
}
