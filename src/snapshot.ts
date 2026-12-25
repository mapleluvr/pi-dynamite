/**
 * Per-request snapshot: the host's view of the session joined with the
 * dynamite store state, plus everything derived from them (ordinals, protected
 * tail, per-entry tokens, turn indexes).
 *
 * Pure aside from reading the store file, so the runtime and the tests share
 * exactly the same construction path.
 */

import {
	type AccountingEntry,
	accountTokens,
	type TokenAccounting,
} from "./accounting.ts";
import {
	ancestorIds,
	type EntryLike,
	isBoundaryEntry,
	isExcludedFromContextEntry,
	isStepStartEntry,
	isTurnStartEntry,
	type MessageLike,
	ordinalMap,
} from "./entries.ts";
import {
	computeProtectedTail,
	type ProtectedConfig,
} from "./protected-tail.ts";
import {
	blockReadiness,
	coveredEntryIds,
	type ProjectionBlock,
	type ProjectionState,
	type VisibleEntry,
} from "./projection.ts";
import { sourceProtocol } from "./protocol.ts";
import { estimateMessageTokens } from "./tokenizer.ts";
import { planReduction, queueTokenWeights, spentCallRanges } from "./vendor/step-feedback.js";
import { type QueueItemState, surveyQueue } from "./queue.ts";
import {
	type BlockRecord,
	foldRecords,
	readRecords,
	type SessionIdentity,
	type SessionIdentityInput,
	type StoreState,
	storePathFor,
} from "./store.ts";

import { digest } from "./journal.ts";
import { currentSource } from "./replacement.ts";
import type { StoreRecord } from "./store.ts";
import { pairProjection, wholeMarks } from "./reduction.ts";
import { releaseReasoning } from "./google-reasoning.ts";
import { agentNote, applyWrites, present } from "./notes.ts";
import { native, signedAnthropicCall, signedGptStep } from "./reasoning.ts";

export type Snapshot = {
	route?: ProjectionState["route"];
	protocolTemplates?: ProjectionState["protocolTemplates"];
	selective?: ProjectionState["selective"];
	identity: SessionIdentity;
	path: string;
	byId: Map<string, EntryLike>;
	ordinals: Map<string, number>;
	entryIdByOrdinal: Map<number, string>;
	leafId: string | null;
	state: StoreState;
	visible: VisibleEntry[];
	/** Messages used only to align the hook transcript, including Pi-excluded entries. */
	alignmentEntries: VisibleEntry[];
	visibleIds: Set<string>;
	/**
	 * Entry ids that are host-written summary boundaries (`/tree` branch
	 * summaries, compaction entries): never numbered, never compressed, never
	 * reduced, never covered (docs/ctx-runtime-model.md §7.2).
	 */
	boundaryIds: Set<string>;
	protectedIds: Set<string>;
	tokensByEntry: Map<string, number>;
	retentionWeight: NonNullable<SnapshotInput["weight"]>;
	/** Tokens per entry, with where each number came from. */
	accounting: TokenAccounting;
	/** Step index per visible entry (agentic steps, the compressible unit). */
	stepByEntry: Map<string, number>;
	currentStep: number;
	/** Turn index per visible entry (host turn boundaries, reporting only). */
	turnByEntry: Map<string, number>;
	currentTurn: number;
};

export type SnapshotInput = {
	records?: StoreRecord[];
	agentDir: string;
	session: SessionIdentityInput;
	leafId: string | null;
	fileEntries: EntryLike[];
	contextEntries: EntryLike[];
	toMessages: (entry: EntryLike) => MessageLike[];
	/** Canonical Pi projection messages; raw messages still determine stable ordinals. */
	toContextMessages?: (entry: EntryLike) => MessageLike[];
	protectedTail: ProtectedConfig;
	/** Per-entry retention and queue weights exclude provider-wide usage deltas. */
	weight?: (message: MessageLike, parent?: string | null) => number;
};

export function buildSnapshot(input: SnapshotInput): Snapshot {
	const identity: SessionIdentity = {
		agentDir: input.agentDir,
		...input.session,
	};
	const byId = new Map(input.fileEntries.map((entry) => [entry.id, entry]));
	const state = foldRecords(
		input.records ?? readRecords(storePathFor(identity)),
		ancestorIds(byId, input.leafId),
	);

	// Raw messages establish stable ordinals. Canonical messages describe the
	// context-hook view used for steps, accounting and compression visibility.
	const messagesByEntry = new Map<string, MessageLike[]>();
	const messagesFor = (entry: EntryLike): MessageLike[] => {
		const cached = messagesByEntry.get(entry.id);
		if (cached) return cached;
		const messages = input.toMessages(entry);
		messagesByEntry.set(entry.id, messages);
		return messages;
	};
	const contextMessagesFor = (entry: EntryLike): MessageLike[] =>
		input.toContextMessages?.(entry) ?? messagesFor(entry);
	const ordinals = ordinalMap(input.fileEntries, (entry) => {
		const messages = messagesFor(entry);
		return (
			messages.length > 0 &&
			!isBoundaryEntry(entry, messages) &&
			!isExcludedFromContextEntry(messages)
		);
	});
	const entryIdByOrdinal = new Map<number, string>();
	for (const [entryId, ordinal] of ordinals)
		entryIdByOrdinal.set(ordinal, entryId);

	const visible: VisibleEntry[] = [];
	const alignmentEntries: VisibleEntry[] = [];
	const boundaryIds = new Set<string>();
	const turnByEntry = new Map<string, number>();
	const stepByEntry = new Map<string, number>();
	const accountingEntries: AccountingEntry[] = [];
	const cut = new Set(state.cut?.ids);
	let turn = 0;
	let step = 0;
	for (const entry of input.contextEntries) {
		const messages = contextMessagesFor(entry);
		if (messages.length === 0) continue;
		const boundary = isBoundaryEntry(entry, messages);
		const excludedFromContext = isExcludedFromContextEntry(messages);
		if (boundary) boundaryIds.add(entry.id);
		const ordinal = ordinals.get(entry.id);
		const visibleEntry: VisibleEntry = {
			entryId: entry.id,
			ordinal,
			messages,
			startsStep: !excludedFromContext && isStepStartEntry(entry, messages),
			boundary,
		};
		alignmentEntries.push(visibleEntry);
		if (excludedFromContext || (ordinal === undefined && !boundary) || cut.has(entry.id)) continue;

		const startsTurn = isTurnStartEntry(entry, messages);
		if (startsTurn) turn += 1;
		if (visibleEntry.startsStep) step += 1;
		visible.push(visibleEntry);
		accountingEntries.push({ entryId: entry.id, messages });
		turnByEntry.set(entry.id, turn);
		stepByEntry.set(entry.id, step);
	}

	if (state.cut) {
		const old = alignmentEntries.filter((e) => cut.has(e.entryId));
		if (old.length !== cut.size || digest(old.map((e) => [e.entryId, e.messages])) !== state.cut.fingerprint)
			throw Error("History Cut source changed; check the Session branch before continuing");
	}

	// Old journals may have a whole mark without a group digest. Rebuild
	// proofs only from original Session messages, never from the mutable
	// hook. The normal projection verifies them against the actual request.
	const legacy = [...state.applied, ...state.pending].flatMap(target =>
		target.kind === "message" && !target.callGroup &&
		byId.get(target.entryId)?.message?.role === "assistant"
			? [{ label: target.entryId, target }] : []);
	if (legacy.length) {
		const originals = alignmentEntries.map(e => ({ ...e, messages: messagesFor(byId.get(e.entryId)!) }));
		const fresh = planReduction(legacy, [], { pending: [], applied: [] }, new Set(), originals);
		const proofs = new Map(fresh.accepted.flatMap(({target}) =>
			target.kind === "message" && target.callGroup ? [[target.entryId, target] as const] : []));
		// Only the derived snapshot changes. Do not mutate the journal records.
		for (const key of ["pending", "applied"] as const)
			state[key] = state[key].map(t => t.kind === "message" && !t.callGroup ? proofs.get(t.entryId) ?? t : t);
	}

	// Billing remains diagnostic: an outlier must not evict the protected tail.
	const accounting = accountTokens({ entries: accountingEntries });
	const weight = input.weight ?? estimateMessageTokens;
	const tokensByEntry = new Map<string, number>();
	for (const { entryId, messages } of accountingEntries) {
		const parent = byId.get(entryId)?.parentId;
		tokensByEntry.set(entryId, messages.reduce((n, m) => n + weight(m, parent), 0));
	}

	const protectedIds = computeProtectedTail(
		visible.map((entry) => ({
			entryId: entry.entryId,
			startsStep: entry.startsStep,
			tokens: tokensByEntry.get(entry.entryId) ?? 0,
		})),
		input.protectedTail,
	).ids;

	return {
		identity,
		path: storePathFor(identity),
		byId,
		ordinals,
		entryIdByOrdinal,
		leafId: input.leafId,
		state,
		visible,
		alignmentEntries,
		visibleIds: new Set(visible.map((entry) => entry.entryId)),
		boundaryIds,
		protectedIds,
		tokensByEntry,
		retentionWeight: weight,
		accounting,
		stepByEntry,
		currentStep: step,
		turnByEntry,
		currentTurn: turn,
	};
}

/** Blocks a trigger has committed, in block order. */
export function committedBlocks(snapshot: Snapshot): BlockRecord[] {
	const blocks: BlockRecord[] = [];
	for (const blockId of snapshot.state.committedBlockIds) {
		const block = snapshot.state.blocks.get(blockId);
		if (
			block &&
			!block.originalBlockIds.some((id) => snapshot.state.cut?.ids.includes(id)) &&
			currentSource(block, snapshot)
		)
			blocks.push(block);
	}
	return blocks.sort((a, b) => a.blockId - b.blockId);
}

export function projectionBlocks(
	blocks: readonly BlockRecord[],
): ProjectionBlock[] {
	return blocks.map((block) => ({
		...(block.change?.span ? { atEnd: true } : {}),
		blockId: block.blockId,
		originalBlockIds: block.originalBlockIds,
		text: block.text,
		verified: block.verified,
	}));
}

export function appliedBlockIds(snapshot: Snapshot): Set<number> {
	const ids = new Set<number>();
	for (const target of snapshot.state.applied) {
		if (target.kind === "block") ids.add(target.blockId);
	}
	return ids;
}

function appliedEntryIds(snapshot: Snapshot): Set<string> {
	const ids = new Set<string>();
	for (const target of snapshot.state.applied) {
		if (target.kind === "message") ids.add(target.entryId);
	}
	return ids;
}

export function projectionState(snapshot: Snapshot): ProjectionState {
	const knownWriteIds = new Set<string>();
	for (const id of snapshot.state.notes.delivered.keys()) knownWriteIds.add(id);
	for (const id of snapshot.state.notes.queued.keys()) knownWriteIds.add(id);
	return {
		notes: present(snapshot.state),
		protocolTemplates: snapshot.protocolTemplates,
		route: snapshot.route,
		selective: snapshot.selective,
		delivered: snapshot.state.addresses,
		frozen: snapshot.state.prefix,
		...(knownWriteIds.size ? { knownWriteIds } : {}),
		cut: snapshot.state.cut,
		committedBlocks: projectionBlocks(committedBlocks(snapshot)),
		reducedBlocks: appliedBlockIds(snapshot),
		reducedEntries: appliedEntryIds(snapshot),
		callMarks: snapshot.state.applied.filter(t => t.kind === "message"),
		reducedReasoning: new Set(snapshot.state.applied.flatMap(t => t.kind === "reasoning" ? [t.entryId] : [])),
	};
}

/**
 * Verified blocks whose sources are still visible and unprotected, in block
 * order. Blocks only become candidates as a prefix: a hole stops the scan so a
 * later block can never overtake an earlier one.
 */
export function candidates(snapshot: Snapshot): BlockRecord[] {
	const { occupied, pendingIds } = pairProjection(snapshot);
	const all = [...snapshot.state.blocks.values()].sort(
		(a, b) => a.blockId - b.blockId,
	);
	const result: BlockRecord[] = [];
	const claimed = new Set(
		all
			.filter((b) => b.change && !snapshot.state.retiredBlockIds.has(b.blockId))
			.flatMap((b) => b.originalBlockIds),
	);
	for (const block of all) {
		if (snapshot.state.retiredBlockIds.has(block.blockId) || !currentSource(block, snapshot)) continue;
		if (block.originalBlockIds.some((id) => snapshot.state.cut?.ids.includes(id))) continue;
		if (!block.change && block.originalBlockIds.some((id) => claimed.has(id))) continue;
		const unavailable = block.change ? pendingIds : occupied;
		if (block.originalBlockIds.some((id) => unavailable.has(id))) continue;
		if (snapshot.state.committedBlockIds.has(block.blockId)) continue;
		const readiness = blockReadiness(
			block,
			snapshot.visibleIds,
			snapshot.protectedIds,
			snapshot.boundaryIds,
			snapshot.visible,
		);
		if (!readiness.ready) {
			if (block.change) continue;
			break;
		}
		result.push(block);
	}
	return result;
}

function queueWeights(s: Snapshot, covered: ReadonlySet<string>) {
	const weights = new Map(s.tokensByEntry);
	const reasoningByEntry = new Map<string, number>();
	const reasoning = new Set(s.state.pending.flatMap(t => t.kind === "reasoning" ? [t.entryId] : []));
	const released = new Set(s.state.applied.flatMap(t => t.kind === "reasoning" ? [t.entryId] : []));
	if (reasoning.size || released.size) for (const { entryId, messages } of s.visible) {
		if (!reasoning.has(entryId) && !released.has(entryId)) continue;
		const m = messages[0];
		const api = sourceProtocol(m.api, s.protocolTemplates);
		const step = s.selective && native(m, s.selective) && signedGptStep(m, api) && Array.isArray(m.content)
			? { ...m, content: m.content.filter(p => p.type !== "thinking") } : releaseReasoning(m, api);
		if (step === m) continue;
		const retained = s.retentionWeight(step, s.byId.get(entryId)?.parentId);
		// A subsequent group fold can only free what remains.
		reasoningByEntry.set(entryId, Math.max(0, (weights.get(entryId) ?? 0) - retained));
		weights.set(entryId, retained);
	}
	const marks = wholeMarks(s.state);
	if (s.route && marks.pending.length) {
		// The shared estimator treats commentary as separately removable.
		// Keep a signed turn's entire weight together until a proven fold.
		const all = [...marks.applied, ...marks.pending];
		const marked = new Set(all.flatMap(t => t.kind === "message" ? [t.entryId] : []));
		const held = new Map<string, number>();
		for (const { entryId, messages } of s.visible) {
			if (!marked.has(entryId)) continue;
			const m = messages[0];
			if (!signedAnthropicCall(m, s.route)) continue;
			held.set(entryId, weights.get(entryId) ?? 0);
			weights.set(entryId, 0);
		}
		if (held.size) {
			const pending = new Set(marks.pending.flatMap(t => t.kind === "message" ? [t.entryId] : []));
			for (const { sourceEntryIds: ids } of spentCallRanges(s.alignmentEntries, all, s.protectedIds, covered)) {
				const credit = held.get(ids[0]);
				if (!credit) continue;
				const target = ids.find(id => pending.has(id));
				if (target) weights.set(target, (weights.get(target) ?? 0) + credit);
			}
		}
	}
	return {
		tokensByEntry: queueTokenWeights(s.alignmentEntries, marks, s.protectedIds, covered, weights),
		reasoningByEntry,
	};
}

export function surveyFor(
	snapshot: Snapshot,
	committed: readonly BlockRecord[],
	forecast = false,
): { items: QueueItemState[]; queuedTokens: number } {
	const available = new Set<number>();
	for (const block of snapshot.state.blocks.values()) {
		if (block.verified && !snapshot.state.retiredBlockIds.has(block.blockId)) available.add(block.blockId);
	}
	const covered = coveredEntryIds(projectionBlocks(committed));
	const merges = applyWrites(snapshot, forecast) ? [...snapshot.state.notes.queued.values()].flatMap(
		d => d.replaces?.map(entryId => ({ kind: "write" as const, entryId })) ?? []) : [];
	return surveyQueue({
		pending: [...snapshot.state.pending, ...merges],
		noteTokens(id) {
			const item = snapshot.state.notes.delivered.get(id);
			if (item) return snapshot.retentionWeight(agentNote(item.draft));
		},
		visibleIds: snapshot.visibleIds,
		protectedIds: snapshot.protectedIds,
		boundaryIds: snapshot.boundaryIds,
		coveredIds: covered,
		...queueWeights(snapshot, covered),
		availableBlockIds: available,
		reducedBlockIds: appliedBlockIds(snapshot),
	});
}
