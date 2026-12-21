/**
 * Record codecs, path fold and v1 JSONL compatibility helpers.
 * Pi production writes through SessionJournal (SQLite).
 *
 * Layout mirrors the Pi session storage so the mapping is 1:1 by name
 * (see docs/ctx-runtime-model.md §8):
 *
 *   <agentDir>/dynamite/sessions/<cwd encoding>/<Pi session file name>
 *
 * The file is append-only JSONL: one header record plus run / block / reduce /
 * cursor records. Records are anchored to the host tree through
 * `atHostEntryId` (the host leaf when the record was written); the effective
 * state for a request is the fold of records whose anchor is an ancestor-or-self
 * of the current host leaf. That keeps branch semantics identical to the host's
 * own "resolve along the current leaf path" rule without maintaining a second
 * tree.
 */

import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { emptyNotes, foldWrite, parseWrite, type WriteRecord } from "./notes.ts";

export const DYNAMITE_DIR_NAME = "dynamite";
export const DYNAMITE_SESSIONS_DIR_NAME = "sessions";
export const STORE_SCHEMA_VERSION = 1;
export const PLUGIN_NAME = "pi-dynamite";

import { decodePairRecord, type PairRecord } from "./vendor/tool-pairs.js";
export type UsageRecord = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
};

export type RunOutcome = "accepted" | "rejected" | "failed" | "superseded";

export type HeaderRecord = {
	type: "dynamite-header";
	schemaVersion: number;
	id: string;
	timestamp: string;
	cwd: string;
	sessionFile: string;
	parentSession?: string;
	plugin: { name: string; version: string };
};

export type RunRecord = {
	type: "run";
	id: string;
	timestamp: string;
	atHostEntryId: string | null;
	stepRange: { from: number; to: number };
	model: { provider: string; id: string };
	usage: UsageRecord;
	outcome: RunOutcome;
	blockId?: number;
	/** Assistant steps of the read-only previous context sent with the window. */
	contextStepRange?: { from: number; to: number };
	/** Exact source entries of the fixed compression window. */
	windowEntryIds?: string[];
	/** Fingerprint of the exact target messages sent to the compressor. */
	windowFingerprint?: string;
	/** Exact source entries of the read-only previous context, when present. */
	contextEntryIds?: string[];
	/** Fingerprint of the exact previous-context messages sent to the compressor. */
	contextFingerprint?: string;
	/** Provider/host error for `failed` runs, kept so a failure stays diagnosable. */
	error?: string;
	/** Verification reason for `rejected` runs. */
	reason?: string;
};

export type BlockRecord = {
	change?: {
		digest: string; id: string; replaces: number[]; fingerprint: string;
		/** Direct phase summaries bind the whole span but leave user entries in place. */
		span?: { users: string[]; skipped: number };
	};
	type: "block";
	id: string;
	timestamp: string;
	atHostEntryId: string | null;
	blockId: number;
	originalBlockIds: string[];
	text: string;
	runId: string;
	verified: boolean;
};

export type ReduceOperation = "queue" | "unqueue" | "apply";

export type ReduceTargetRecord =
	| { kind: "write"; entryId: string }
	| { kind: "message"; entryId: string; callGroup?: string }
	| { kind: "reasoning"; entryId: string; selective?: true }
	| { kind: "block"; blockId: number };

export type ReduceRecord = {
	type: "reduce";
	id: string;
	timestamp: string;
	atHostEntryId: string | null;
	op: ReduceOperation;
	targets: ReduceTargetRecord[];
	/** Who queued it; `apply` records are written by the engine itself. */
	source?: "user" | "model";
	reason?: string;
	trigger?: string;
	releasedTokens?: number;
};

export type TriggerCause = "occupancy" | "reduce-threshold" | "flush";

function isPolicyReason(
	value: unknown,
): value is NonNullable<NonNullable<CursorRecord["lastTrigger"]>["policyReason"]> {
	return (
		value === "volume" || value === "wait" || value === "ride" || value === "pressure" || value === "urgent"
	);
}

/** Local estimates from the same projection as the applied batch. */
export type CleanupLanding = { trigger: number; goal: number; before: number; projected: number };

export type CursorRecord = {
	type: "cursor";
	id: string;
	timestamp: string;
	atHostEntryId: string | null;
	compressedThroughStep: number;
	/** The tail in force when the trigger ran (unit: agentic step). */
	protectedTail: { steps: number; tokens: number };
	lastTrigger?: {
		cause: TriggerCause;
		/** Optional refinement; keep the legacy trigger class readable by older stores. */
		policyReason?: import("./vendor/application-policy.js").ApplicationDecision["reason"];
		tokensBefore: number;
		landing?: CleanupLanding;
		appliedBlockIds: number[];
		appliedPairIds?: string[];
	};
};

type Anchored = { id: string; timestamp: string; atHostEntryId: string | null };
export type PrefixRecord = Anchored & {
	type: "prefix";
	remove?: string[];
	additions: import("./vendor/step-feedback.js").PrefixDecision[];
	/** Source → first carrier. Retired headers must not cause a second announcement. */
	addresses?: [string, string][];
};
export type CutRecord = Anchored & {
	type: "cut";
	ids: string[];
	fingerprint: string;
	marker: string;
};
export type Admission = Anchored & {
	type: "admission";
	/** Missing on pre-slot journals: the request's own anchor then ends the legacy prefix. */
	legacyTagsThrough?: string | null;
	/** Length of the on-path applied list still using pre-upgrade call markers. */
	legacyAppliedCount?: number;
	request: string;
	tokens?: number;
	route?: string;
	endpointHash?: string;
	outputLimit?: number;
	/** Matched working projection at preparation. Never used for enforcement. */
	budget?: { window: number; max: number; projected?: number; fitted?: boolean };
	reportedInput?: number;
	reportedWindow?: number;
	/** Derived evidence only; raw capacity counters above remain unchanged. */
	meter?: import("./occupancy.ts").MeterReceipt;
	outcome: "prepared" | "sent" | "rejected" | "unknown";
};
/** SQLite only. A stop receipt carries a fingerprint, never a copy of the prompt. */
export type PauseRecord = Anchored & {
	type: "pause";
	phase: "input" | "continuation" | "withdrawn";
	route?: string;
	code: string;
	/** Local target for a separately authorized cut after a provider refusal. */
	cutTarget?: number;
	fingerprint: string;
};

export type StoreRecord =
	| WriteRecord
	| PauseRecord
	| PrefixRecord
	| CutRecord
	| Admission
	| PairRecord
	| HeaderRecord
	| RunRecord
	| BlockRecord
	| ReduceRecord
	| CursorRecord;

export type StoreState = {
	notes: ReturnType<typeof emptyNotes>;
	decisions: ReduceRecord[];
	prefix: Map<string, import("./vendor/step-feedback.js").PrefixDecision>;
	addresses: Map<string, string>;
	retiredBlockIds: Set<number>;
	cut?: CutRecord;
	managed?: boolean;
	/** Last on-path transport observation, including unconfirmed attempts. */
	lastAdmission?: Admission;
	legacyAppliedCount: number;
	pairRecords: PairRecord[];
	appliedPairIds: Set<string>;
	header?: HeaderRecord;
	blocks: Map<number, BlockRecord>;
	runs: RunRecord[];
	/** Queued but not yet applied. */
	pending: ReduceTargetRecord[];
	/** Applied by a trigger; the projection omits these. */
	applied: ReduceTargetRecord[];
	/** Blocks a trigger has committed; the projection substitutes these. */
	committedBlockIds: Set<number>;
	cursor?: CursorRecord;
	/** Records skipped because their anchor is not on the current path. */
	offPath: number;
};

export type SessionIdentity = {
	/** Pi agent dir returned by `getAgentDir()`. */
	agentDir: string;
	/** Pi session id (also part of the Pi file name). */
	sessionId: string;
	/** Absolute path of the Pi session file, when known. */
	sessionFile?: string;
	cwd: string;
	parentSession?: string;
};

/** Session identity without the agent dir (which the engine holds separately). */
export type SessionIdentityInput = Omit<SessionIdentity, "agentDir">;

export function dynamiteRoot(agentDir: string): string {
	return join(agentDir, DYNAMITE_DIR_NAME);
}

export function dynamiteSessionsRoot(agentDir: string): string {
	return join(dynamiteRoot(agentDir), DYNAMITE_SESSIONS_DIR_NAME);
}

/** cwd encoding used by the host for its session directory. */
export function encodeCwd(cwd: string): string {
	return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function baseName(filePath: string): string {
	const parts = filePath.split(/[/\\]/);
	return parts.at(-1) || "";
}

/**
 * Store path for one host session file. Falls back to `<sessionId>.jsonl` when
 * the host session file path is unknown (in-memory sessions).
 */
export function storePathFor(identity: SessionIdentity): string {
	const dir = join(
		dynamiteSessionsRoot(identity.agentDir),
		encodeCwd(identity.cwd),
	);
	const file = identity.sessionFile
		? baseName(identity.sessionFile)
		: `${identity.sessionId}.jsonl`;
	return join(dir, file);
}

export function makeHeader(
	identity: SessionIdentity,
	version: string,
	now: string,
): HeaderRecord {
	const header: HeaderRecord = {
		type: "dynamite-header",
		schemaVersion: STORE_SCHEMA_VERSION,
		id: identity.sessionId,
		timestamp: now,
		cwd: identity.cwd,
		sessionFile: identity.sessionFile
			? baseName(identity.sessionFile)
			: `${identity.sessionId}.jsonl`,
		plugin: { name: PLUGIN_NAME, version },
	};
	if (identity.parentSession) header.parentSession = identity.parentSession;
	return header;
}

export function newRecordId(): string {
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Appends records, creating the file and its header when missing. */
export function appendRecords(
	path: string,
	records: StoreRecord[],
	options: { header?: HeaderRecord } = {},
): void {
	if (records.length === 0) return;
	mkdirSync(dirname(path), { recursive: true });
	let payload = "";
	if (!existsSync(path) && options.header)
		payload += `${JSON.stringify(options.header)}\n`;
	for (const record of records) payload += `${JSON.stringify(record)}\n`;
	appendFileSync(path, payload, "utf8");
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Own enumerable fields of a value, when it is a plain object. */
function fields(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return undefined;
	return Object.fromEntries(Object.entries(value));
}

function asStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const values = value.filter((item): item is string => typeof item === "string");
	return values.length === value.length ? values : undefined;
}

function parseTarget(value: unknown): ReduceTargetRecord | undefined {
	const raw = fields(value);
	if (!raw) return undefined;
	if (raw.kind === "write" && typeof raw.entryId === "string") return {kind:"write", entryId:raw.entryId};
	if (raw.kind === "reasoning") {
		const entryId = asString(raw.entryId);
		if (raw.selective !== undefined && raw.selective !== true) return undefined;
		return entryId ? { kind: "reasoning", entryId, ...(raw.selective ? { selective: true } : {}) } : undefined;
	}
	if (raw.kind === "message") {
		const entryId = asString(raw.entryId);
		if (entryId === undefined) return;
		const proof = raw.callGroup;
		if (proof === undefined) return { kind: "message", entryId };
		if (typeof proof !== "string" || !/^[a-f0-9]{64}$/.test(proof)) return;
		return { kind: "message", entryId, callGroup: proof };
	}
	if (raw.kind === "block") {
		const blockId = asNumber(raw.blockId);
		return blockId === undefined ? undefined : { kind: "block", blockId };
	}
	return undefined;
}

function parseHeader(raw: Record<string, unknown>): HeaderRecord | undefined {
	const schemaVersion = asNumber(raw.schemaVersion);
	const id = asString(raw.id);
	const timestamp = asString(raw.timestamp);
	const cwd = asString(raw.cwd);
	const sessionFile = asString(raw.sessionFile);
	const plugin = fields(raw.plugin);
	if (schemaVersion === undefined || id === undefined || timestamp === undefined)
		return undefined;
	if (cwd === undefined || sessionFile === undefined || !plugin)
		return undefined;

	const header: HeaderRecord = {
		type: "dynamite-header",
		schemaVersion,
		id,
		timestamp,
		cwd,
		sessionFile,
		plugin: {
			name: asString(plugin.name) ?? PLUGIN_NAME,
			version: asString(plugin.version) ?? "0",
		},
	};
	const parentSession = asString(raw.parentSession);
	if (parentSession) header.parentSession = parentSession;
	return header;
}

function parseRun(raw: Record<string, unknown>): RunRecord | undefined {
	const id = asString(raw.id);
	const timestamp = asString(raw.timestamp);
	const model = fields(raw.model);
	const usage = fields(raw.usage);
	const stepRange = fields(raw.stepRange) ?? fields(raw.turnRange);
	const outcome = raw.outcome;
	if (
		id === undefined ||
		timestamp === undefined ||
		!model ||
		!usage ||
		!stepRange
	)
		return undefined;
	if (
		outcome !== "accepted" &&
		outcome !== "rejected" &&
		outcome !== "failed" &&
		outcome !== "superseded"
	)
		return undefined;

	const provider = asString(model.provider);
	const modelId = asString(model.id);
	const from = asNumber(stepRange.from);
	const to = asNumber(stepRange.to);
	const input = asNumber(usage.input);
	const output = asNumber(usage.output);
	const cacheRead = asNumber(usage.cacheRead) ?? 0;
	const cacheWrite = asNumber(usage.cacheWrite) ?? 0;
	if (
		provider === undefined ||
		modelId === undefined ||
		from === undefined ||
		to === undefined
	)
		return undefined;
	if (input === undefined || output === undefined) return undefined;

	const run: RunRecord = {
		type: "run",
		id,
		timestamp,
		atHostEntryId: asString(raw.atHostEntryId) ?? null,
		stepRange: { from, to },
		model: { provider, id: modelId },
		usage: { input, output, cacheRead, cacheWrite },
		outcome,
	};
	const blockId = asNumber(raw.blockId);
	if (blockId !== undefined) run.blockId = blockId;
	const windowEntryIds = asStringArray(raw.windowEntryIds);
	if (windowEntryIds !== undefined) run.windowEntryIds = windowEntryIds;
	const windowFingerprint = asString(raw.windowFingerprint);
	if (windowFingerprint !== undefined) run.windowFingerprint = windowFingerprint;
	const contextEntryIds = asStringArray(raw.contextEntryIds);
	if (contextEntryIds !== undefined) run.contextEntryIds = contextEntryIds;
	const contextFingerprint = asString(raw.contextFingerprint);
	if (contextFingerprint !== undefined) run.contextFingerprint = contextFingerprint;
	// What the compressor was given is part of the record, not just of the call:
	// the prompt text is not stored, so this is how a stored run shows its context.
	const contextSteps = fields(raw.contextStepRange);
	if (contextSteps) {
		const from = asNumber(contextSteps.from);
		const to = asNumber(contextSteps.to);
		if (from !== undefined && to !== undefined)
			run.contextStepRange = { from, to };
	}
	// Failure detail is part of the record: without it a failed run is only a
	// number in the ledger, and the reason never survives the notification.
	const error = asString(raw.error);
	if (error !== undefined) run.error = error;
	const reason = asString(raw.reason);
	if (reason !== undefined) run.reason = reason;
	return run;
}

function parseBlock(raw: Record<string, unknown>): BlockRecord | undefined {
	const id = asString(raw.id);
	const timestamp = asString(raw.timestamp);
	const blockId = asNumber(raw.blockId);
	const text = asString(raw.text);
	const runId = asString(raw.runId);
	if (id === undefined || timestamp === undefined || blockId === undefined)
		return undefined;
	if (text === undefined || runId === undefined) return undefined;

	const originals = Array.isArray(raw.originalBlockIds)
		? raw.originalBlockIds.filter(
				(entry): entry is string => typeof entry === "string",
			)
		: [];
	if (originals.length === 0) return undefined;

	return {
		type: "block",
		id,
		timestamp,
		atHostEntryId: asString(raw.atHostEntryId) ?? null,
		blockId,
		originalBlockIds: originals,
		text,
		runId,
		verified: raw.verified === true,
	};
}

function parseReduce(raw: Record<string, unknown>): ReduceRecord | undefined {
	const op = raw.op;
	if (op !== "queue" && op !== "unqueue" && op !== "apply") return undefined;
	const id = asString(raw.id);
	const timestamp = asString(raw.timestamp);
	if (id === undefined || timestamp === undefined) return undefined;

	const parsed = Array.isArray(raw.targets) ? raw.targets.map(parseTarget) : [];
	const targets = parsed.filter(
		(target): target is ReduceTargetRecord => target !== undefined,
	);
	// Never recover a subset of a single reduction (for example, its
	// receipts without the assistant whose callGroup proof was malformed).
	if (targets.length === 0 || targets.length !== parsed.length) return undefined;

	const record: ReduceRecord = {
		type: "reduce",
		id,
		timestamp,
		atHostEntryId: asString(raw.atHostEntryId) ?? null,
		op,
		targets,
	};
	if (raw.source === "user" || raw.source === "model")
		record.source = raw.source;
	if (typeof raw.reason === "string") record.reason = raw.reason;
	const trigger = asString(raw.trigger);
	if (trigger) record.trigger = trigger;
	const releasedTokens = asNumber(raw.releasedTokens);
	if (releasedTokens !== undefined) record.releasedTokens = releasedTokens;
	return record;
}

function parseLanding(value: unknown): CleanupLanding | undefined {
	const item = fields(value);
	if (!item) return;
	const { trigger, goal, before, projected } = item;
	const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
	if (count(trigger) && count(goal) && goal > 0 && goal < trigger && count(before) && count(projected))
		return { trigger, goal, before, projected };
}

function parseCursor(raw: Record<string, unknown>): CursorRecord | undefined {
	const id = asString(raw.id);
	const timestamp = asString(raw.timestamp);
	const compressedThroughStep =
		asNumber(raw.compressedThroughStep) ?? asNumber(raw.compressedThroughTurn);
	if (
		id === undefined ||
		timestamp === undefined ||
		compressedThroughStep === undefined
	)
		return undefined;

	const tail = fields(raw.protectedTail);
	const cursor: CursorRecord = {
		type: "cursor",
		id,
		timestamp,
		atHostEntryId: asString(raw.atHostEntryId) ?? null,
		compressedThroughStep,
		protectedTail: {
			steps: asNumber(tail?.steps) ?? asNumber(tail?.turns) ?? 0,
			tokens: asNumber(tail?.tokens) ?? 0,
		},
	};
	const trigger = fields(raw.lastTrigger);
	if (trigger) {
		const cause = trigger.cause;
		if (
			cause === "occupancy" ||
			cause === "reduce-threshold" ||
			cause === "flush"
		) {
			const applied = Array.isArray(trigger.appliedBlockIds)
				? trigger.appliedBlockIds.filter(
						(entry): entry is number => typeof entry === "number",
					)
				: [];
			const landing = parseLanding(trigger.landing);
			cursor.lastTrigger = {
				...(landing && landing.before === trigger.tokensBefore ? { landing } : {}),
				cause,
				...(isPolicyReason(trigger.policyReason) ? { policyReason: trigger.policyReason } : {}),
				tokensBefore: asNumber(trigger.tokensBefore) ?? 0,
				appliedBlockIds: applied,
				...(Array.isArray(trigger.appliedPairIds) &&
				trigger.appliedPairIds.every((id) => typeof id === "string" && /^[a-f0-9]{64}$/.test(id))
					? { appliedPairIds: trigger.appliedPairIds }
					: {}),
			};
		}
	}
	return cursor;
}

/**
 * Narrow type guard for a parsed line: a syntactically valid but structurally
 * broken record must not reach the fold — a `{type:"reduce"}` line without
 * targets would otherwise throw on every request that reads the store.
 */
export function asRecord(value: unknown): StoreRecord | undefined {
	const raw = fields(value);
	if (!raw) return undefined;
	if (raw.type === "write") return parseWrite(raw);
	if (raw.type === "pair-edit") return decodePairRecord(raw);
	switch (raw.type) {
		case "dynamite-header":
			return parseHeader(raw);
		case "run":
			return parseRun(raw);
		case "block":
			return parseBlock(raw);
		case "reduce":
			return parseReduce(raw);
		case "cursor":
			return parseCursor(raw);
		default:
			return undefined;
	}
}

export function readRecords(path: string): StoreRecord[] {
	if (!existsSync(path)) return [];
	const raw = readFileSync(path, "utf8");
	const records: StoreRecord[] = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const record = asRecord(JSON.parse(trimmed));
			if (record) records.push(record);
		} catch {
			// A malformed line must not take the whole store down; skip it.
		}
	}
	return records;
}

function isOnPath(
	record: StoreRecord,
	ancestors: ReadonlySet<string> | null,
): boolean {
	if (record.type === "dynamite-header") return false;
	// `null` means "no tree context" (reporting another session's store):
	// every record applies.
	if (ancestors === null) return true;
	const anchor = record.atHostEntryId;
	if (anchor === null || anchor === undefined) return true;
	return ancestors.has(anchor);
}

/** Two reduce targets are the same item (used while folding queue/unqueue). */
function sameTarget(a: ReduceTargetRecord, b: ReduceTargetRecord): boolean {
	if (a.kind !== "block" && b.kind === a.kind)
		return a.entryId === b.entryId;
	if (a.kind === "block" && b.kind === "block") return a.blockId === b.blockId;
	return false;
}

/**
 * Store files belonging to one session id, wherever that session was run: the
 * store mirrors the host file name, which embeds the id, so a cross-session
 * lookup needs no host session manager.
 */
export function findStoreFiles(agentDir: string, sessionId: string): string[] {
	const root = dynamiteSessionsRoot(agentDir);
	if (!existsSync(root)) return [];
	const matches: string[] = [];
	const suffix = `_${sessionId}.jsonl`;

	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const dirPath = join(root, entry.name);
		for (const file of readdirSync(dirPath)) {
			if (file === `${sessionId}.jsonl` || file.endsWith(suffix))
				matches.push(join(dirPath, file));
		}
	}
	return matches.sort(compareStrings);
}

function compareStrings(a: string, b: string): number {
	if (a < b) return -1;
	if (a > b) return 1;
	return 0;
}

/**
 * Folds the record log into the state that applies to the current leaf.
 *
 * `ancestors` is the ancestor-or-self set of the current host leaf; records
 * anchored off-path belong to an abandoned branch and are ignored. Pass `null`
 * when there is no tree context (another session's store) to accept every
 * record.
 */
export function foldRecords(
	records: StoreRecord[],
	ancestors: ReadonlySet<string> | null,
): StoreState {
	const state: StoreState = {
		notes: emptyNotes(), decisions: [],
		prefix: new Map(),
		addresses: new Map(),
		legacyAppliedCount: 0,
		retiredBlockIds: new Set(),
		pairRecords: [],
		appliedPairIds: new Set(),
		blocks: new Map(),
		runs: [],
		pending: [],
		applied: [],
		committedBlockIds: new Set(),
		offPath: 0,
	};

	for (const [index, record] of records.entries()) {
		if (record.type === "dynamite-header") {
			state.header = record;
			continue;
		}
		if (!isOnPath(record, ancestors)) {
			state.offPath += 1;
			continue;
		}
		if (record.type === "prefix") {
			for (const id of record.remove ?? []) state.prefix.delete(id);
			for (const decision of record.additions) state.prefix.set(decision.entryId, decision);
			for (const [source, carrier] of record.addresses ?? []) state.addresses.set(source, carrier);
			continue;
		}
		if (record.type === "admission") {
			state.lastAdmission = record;
			// Applied targets are append-only on this branch. A manual flush after
			// the last old request must not inherit its Assistant placeholders.
			state.legacyAppliedCount = record.legacyAppliedCount ?? state.applied.length;
			if (record.outcome === "sent") state.managed = true;
			continue;
		}
		if (record.type === "cut") {
			state.cut = record;
			continue;
		}
		if (record.type === "pair-edit") {
			state.pairRecords.push(record);
			continue;
		}
		if (record.type === "block") {
			state.blocks.set(record.blockId, record);
			continue;
		}
		if (record.type === "run") {
			state.runs.push(record);
			continue;
		}
		if (record.type === "write") {
			// A cross-session count has no selected branch. Mutually exclusive
			// revisions may share the same parent draft on sibling branches.
			if (ancestors !== null) foldWrite(state.notes, record);
			continue;
		}
		if (record.type === "reduce") {
			if (record.op === "queue" && record.reason) state.decisions.push(record);
			for (const target of record.targets) {
				if (record.op === "queue") {
					// A whole Gemini mark subsumes a waiting reasoning mark.
					// GPT keeps both: a message mark retains paired reasoning.
					if (target.kind === "message")
						state.pending = state.pending.filter(t => t.kind !== "reasoning" || t.selective || t.entryId !== target.entryId);
					if (!state.pending.some((candidate) => sameTarget(candidate, target)))
						state.pending.push(target);
					continue;
				}
				state.pending = state.pending.filter(
					(candidate) => !sameTarget(candidate, target),
				);
				if (record.op === "apply") {
					if (!state.applied.some((candidate) => sameTarget(candidate, target)))
						state.applied.push(target);
				}
			}
			// A crash can leave only the prepared receipt, written just before
			// its staged reductions in the same transaction.
			const previous = records[index - 1];
			if (
				record.op === "apply" && previous?.type === "admission" && previous.outcome === "prepared" &&
				previous.legacyAppliedCount === undefined && previous.atHostEntryId === record.atHostEntryId
			) state.legacyAppliedCount = state.applied.length;
			continue;
		}
		if (record.type === "cursor") {
			state.cursor = record;
			for (const key of record.lastTrigger?.appliedPairIds ?? []) state.appliedPairIds.add(key);
			for (const blockId of record.lastTrigger?.appliedBlockIds ?? []) {
				for (const prior of state.blocks.get(blockId)?.change?.replaces ?? []) {
					state.committedBlockIds.delete(prior);
					state.retiredBlockIds.add(prior);
				}
				state.committedBlockIds.add(blockId);
			}
		}
	}

	return state;
}

export function loadState(
	path: string,
	ancestors: ReadonlySet<string>,
): { state: StoreState; path: string } {
	const records = readRecords(path);
	return { state: foldRecords(records, ancestors), path };
}

/** Sum of usage over every run, including rejected/failed/superseded ones. */
export function totalUsage(runs: readonly RunRecord[]): UsageRecord {
	const total: UsageRecord = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
	};
	for (const run of runs) {
		total.input += run.usage.input;
		total.output += run.usage.output;
		total.cacheRead += run.usage.cacheRead;
		total.cacheWrite += run.usage.cacheWrite;
	}
	return total;
}

export type ModelStretch = {
	from: number;
	to: number;
	model: string;
	runs: number;
	failures: number;
};

/**
 * Groups the compression runs into stretches of one model, in run order, so the
 * status view can show which model worked on which turns (including mid-session
 * model changes).
 *
 * Only an accepted run extends a stretch: a failed/rejected/superseded run may
 * carry a turn range that is not on the current leaf (a superseded run is
 * anchored globally), and stretching `to` over it would attribute turns to a
 * model that never touched them there. The run is still counted in `failures`.
 */
export function modelTimeline(runs: readonly RunRecord[]): ModelStretch[] {
	const stretches: ModelStretch[] = [];
	for (const run of runs) {
		const model = `${run.model.provider}/${run.model.id}`;
		const last = stretches.at(-1);
		if (last && last.model === model) {
			if (run.outcome === "accepted")
				last.to = Math.max(last.to, run.stepRange.to);
			last.runs += 1;
			if (run.outcome !== "accepted") last.failures += 1;
			continue;
		}
		stretches.push({
			from: run.stepRange.from,
			to: run.stepRange.to,
			model,
			runs: 1,
			failures: run.outcome === "accepted" ? 0 : 1,
		});
	}
	return stretches;
}
