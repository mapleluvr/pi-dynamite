/**
 * Request-assembly projection.
 *
 * Everything the model sees is decided here (docs/ctx-runtime-model.md §3):
 * finished `[Compaction:N]` blocks replace the raw MessageBlocks they were
 * generated from, reduced compaction blocks disappear, reduced raw messages are
 * blanked in place, and retained entries expose their ordinals by message shape.
 *
 * The stored trajectory is never touched; the host rebuilds it unchanged on the
 * next materialization.
 *
 * Pure module: no host imports, so the unit tests run under plain Node.
 */

import { sourceProtocol, type Overrides } from "./protocol.ts";
import { isDeepStrictEqual } from "node:util";
import {
	assistantSlot,
	blankVisibleText,
	carrierHeader,
	type CarrierSlot,
	type EntryLike,
	hasPseudoNoteTail,
	markedText,
	type MessageLike,
	type ProseAddress,
	sameMessage,
	tagVisibleText,
	toolHeader,
	type ToolSlot,
} from "./entries.ts";
import { spentCallRanges, toolGroups, type SpentCallRange } from "./vendor/step-feedback.js";
import type { ReduceTargetRecord } from "./store.ts";
import { releaseReasoning } from "./google-reasoning.ts";
import { native, signedAnthropicCall, signedGptStep, truncatedReasoning } from "./reasoning.ts";
import type { FeedbackModel } from "./feedback.ts";
import { intersectsProtected } from "./protected-tail.ts";
import { agentNote, type Delivered } from "./notes.ts";

export type ProjectionBlock = {
	/** Direct phases report the outcome after the last covered action. */
	atEnd?: boolean;
	blockId: number;
	originalBlockIds: string[];
	text: string;
	verified: boolean;
};

export type ProjectionState = {
	notes?: Delivered[];
	cut?: { ids: string[]; marker: string };
	/**
	 * Blocks **committed by a trigger**, in block order. Candidates that no
	 * trigger has committed yet stay out of the request: substitution happens at
	 * trigger time only (docs/ctx-runtime-model.md §3).
	 */
	committedBlocks: ProjectionBlock[];
	/** Block ids deleted by a reduce trigger. */
	reducedBlocks: ReadonlySet<number>;
	/** Raw entry ids blanked by a reduce trigger. */
	reducedEntries: ReadonlySet<string>;
	/** Proofs are recorded with new marks or derived from original Session entries. */
	callMarks?: readonly Exclude<ReduceTargetRecord, { kind: "reasoning" | "write" }>[];
	reducedReasoning?: ReadonlySet<string>;
	protocolTemplates?: Overrides;
	route?: FeedbackModel;
	selective?: FeedbackModel;
	knownWriteIds?: ReadonlySet<string>;
	delivered?: ReadonlyMap<string, string>;
	frozen?: ReadonlyMap<string, unknown>;
};

export type VisibleEntry = {
	entryId: string;
	ordinal: number | undefined;
	messages: MessageLike[];
	/**
	 * Step boundary, computed once in the snapshot (`isStepStartEntry`): the
	 * window and the protected tail must agree with the step indexes the request
	 * is projected with. A step is the smallest compressible unit — an assistant
	 * response plus the tool results it asked for.
	 */
	startsStep: boolean;
	/**
	 * True for host-written summaries (`/tree` branch summaries, compaction
	 * entries): opaque boundaries that are never tagged, never covered and never
	 * reduced (docs/ctx-runtime-model.md §7.2).
	 */
	boundary: boolean;
};

export type PendingBlockReason =
	| "unverified"
	| "missing-source"
	| "boundary-source"
	| "protected"
	| "incomplete-tool-pair"
	| "out-of-prefix";
export type ProjectionOutcome = {
	/** Provenance per emitted message, including folded pairs and summaries. */
	owners: string[][];
	messages: MessageLike[];
	/** Request-local offsets after substitution. Used only for single-message tool hints. */
	toolSlots: Map<string, ToolSlot>;
	/** Non-toolResult carriers carrying preceding prose assistant addresses. */
	carrierSlots: Map<string, CarrierSlot>;
	/** Blocks actually substituted into this request. */
	appliedBlockIds: number[];
	/** Blocks held back, with the reason. */
	pendingBlocks: { blockId: number; reason: PendingBlockReason }[];
	/** Applied whole-entry marks, including turns still retained by the protocol. */
	omittedEntries: string[];
	/** Original ordinals of incomplete, empty turns excluded from replay only. */
	skippedReasoning?: number[];
	/** Messages that received or already had an `[#N]` tag. */
	tagged: number;
	/** False when the incoming messages did not match the entry-derived ones. */
	aligned: boolean;
};

function blockMarker(blockId: number): string {
	return `[Compaction:${blockId}]`;
}

/** Raw entries replaced by the given (committed) blocks. */
export function coveredEntryIds(
	blocks: readonly ProjectionBlock[],
): Set<string> {
	const ids = new Set<string>();
	for (const block of blocks) {
		for (const entryId of block.originalBlockIds) ids.add(entryId);
	}
	return ids;
}

/** A compaction block becomes one user-role message, as the host does for summaries. */
function blockMessage(block: ProjectionBlock, timestamp?: number): MessageLike {
	return {
		role: "user",
		content: [
			{ type: "text", text: `${blockMarker(block.blockId)}\n${block.text}` },
		],
		timestamp: timestamp ?? Date.now(),
	};
}

/**
 * Aligns the incoming request messages with the messages derived from the
 * visible entries. Returns the entry id per incoming index, or undefined when
 * the two sequences diverge.
 */
function alignMessages(
	incoming: readonly MessageLike[],
	expected: readonly { entryId: string; messages: MessageLike[] }[],
): { ok: true; perIndex: (string | undefined)[] } | { ok: false; at: number } {
	const perIndex: (string | undefined)[] = [];
	const expectedCount = expected.reduce(
		(sum, entry) => sum + entry.messages.length,
		0,
	);
	let cursor = 0;
	for (const entry of expected) {
		for (const message of entry.messages) {
			const actual = incoming[cursor];
			if (!actual || !sameMessage(actual, message))
				return { ok: false, at: cursor };
			perIndex.push(entry.entryId);
			cursor += 1;
		}
	}
	for (let index = expectedCount; index < incoming.length; index += 1)
		perIndex.push(undefined);
	return { ok: true, perIndex };
}

/**
 * Readiness of a block for the request: verified, every source still visible,
 * none of them protected, and none of them a boundary summary. This is the
 * single policy shared by the projection prefix and the compressor's candidate
 * scan.
 */
function nativeToolCallIds(message: MessageLike): string[] {
	if (message.role !== "assistant" || !Array.isArray(message.content))
		return [];
	return message.content.flatMap((part) =>
		part &&
		typeof part === "object" &&
		part.type === "toolCall" &&
		typeof part.id === "string"
			? [part.id]
			: [],
	);
}

function nativeToolResultId(message: MessageLike): string | undefined {
	return message.role === "toolResult" && typeof message.toolCallId === "string"
		? message.toolCallId
		: undefined;
}

/**
 * Checks Pi-native call/result associations in the current visible projection.
 * A block must cover both sides of every association it touches.
 */
export function splitToolPair(
	block: ProjectionBlock,
	visible: readonly VisibleEntry[],
): string[] | undefined {
	const covered = new Set(block.originalBlockIds);
	const calls = new Map<string, Set<string>>();
	const results = new Map<string, Set<string>>();
	for (const entry of visible) {
		for (const message of entry.messages) {
			for (const callId of nativeToolCallIds(message)) {
				const ids = calls.get(callId) ?? new Set<string>();
				ids.add(entry.entryId);
				calls.set(callId, ids);
			}
			const resultId = nativeToolResultId(message);
			if (!resultId) continue;
			const ids = results.get(resultId) ?? new Set<string>();
			ids.add(entry.entryId);
			results.set(resultId, ids);
		}
	}

	const ids = new Set([...calls.keys(), ...results.keys()]);
	for (const id of ids) {
		const callEntries = calls.get(id) ?? new Set<string>();
		const resultEntries = results.get(id) ?? new Set<string>();
		if (callEntries.size === 0 || resultEntries.size === 0) continue;
		const associated = [...callEntries, ...resultEntries];
		const coveredCount = associated.filter((entryId) => covered.has(entryId)).length;
		if (coveredCount > 0 && coveredCount < associated.length) {
			const group = new Set(associated);
			for (const [call, entries] of calls)
				if ([...entries].some(entry => callEntries.has(entry)))
					for (const result of results.get(call) ?? []) group.add(result);
			return visible.filter(e => group.has(e.entryId)).map(e => e.entryId);
		}
	}
}

export function blockReadiness(
	block: ProjectionBlock,
	visibleIds: ReadonlySet<string>,
	protectedIds: ReadonlySet<string>,
	boundaryIds: ReadonlySet<string>,
	visible: readonly VisibleEntry[] = [],
): { ready: true } | { ready: false; reason: PendingBlockReason } {
	if (!block.verified) return { ready: false, reason: "unverified" };
	if (!block.originalBlockIds.every((id) => visibleIds.has(id)))
		return { ready: false, reason: "missing-source" };
	// A block written before the boundary rule existed (or by an older build) may
	// claim a host summary as its source: it must never apply again.
	if (intersectsProtected(block.originalBlockIds, boundaryIds))
		return { ready: false, reason: "boundary-source" };
	if (intersectsProtected(block.originalBlockIds, protectedIds))
		return { ready: false, reason: "protected" };
	if (splitToolPair(block, visible))
		return { ready: false, reason: "incomplete-tool-pair" };
	return { ready: true };
}

/**
 * Decides which committed blocks land in this request: the longest prefix whose
 * source entries are all visible, none of which sits in the protected tail, and
 * none of which is a boundary summary.
 */
export function selectAppliedBlocks(
	blocks: readonly ProjectionBlock[],
	visible: readonly VisibleEntry[],
	visibleIds: ReadonlySet<string>,
	protectedIds: ReadonlySet<string>,
	boundaryIds: ReadonlySet<string>,
): {
	applied: ProjectionBlock[];
	pending: { blockId: number; reason: PendingBlockReason }[];
} {
	const ordered = [...blocks].sort((a, b) => a.blockId - b.blockId);
	const applied: ProjectionBlock[] = [];
	const pending: { blockId: number; reason: PendingBlockReason }[] = [];
	let prefixClosed = false;

	for (const block of ordered) {
		if (prefixClosed) {
			pending.push({ blockId: block.blockId, reason: "out-of-prefix" });
			continue;
		}
		const readiness = blockReadiness(
			block,
			visibleIds,
			protectedIds,
			boundaryIds,
			visible,
		);
		if (!readiness.ready) {
			pending.push({ blockId: block.blockId, reason: readiness.reason });
			prefixClosed = true;
			continue;
		}
		applied.push(block);
	}
	return { applied, pending };
}

/**
 * Projects the request. When alignment fails the incoming messages are returned
 * unchanged and `aligned` is false: a mis-aligned request must not be rewritten.
 */
export function project(input: {
	switched?: boolean;
	messages: MessageLike[];
	visible: VisibleEntry[];
	/** Messages used only to align context-hook entries that are not model-visible. */
	alignmentEntries?: VisibleEntry[];
	originals?: ReadonlyMap<string, EntryLike>;
	/** Group replacement permitted only for this exact, completely aligned request. */
	edited?: SpentCallRange[];
	state: ProjectionState;
	protectedIds: ReadonlySet<string>;
	/** Entry ids that are host-written summary boundaries (never rewritten). */
	boundaryIds: ReadonlySet<string>;
}): ProjectionOutcome {
	const { messages, visible, state, protectedIds, boundaryIds } = input;
	const visibleIds = new Set(visible.map((entry) => entry.entryId));
	const visibleById = new Map(visible.map(entry => [entry.entryId, entry]));
	const skippedReasoning: number[] = [];

	const { applied, pending } = selectAppliedBlocks(
		state.committedBlocks,
		visible,
		visibleIds,
		protectedIds,
		boundaryIds,
	);
	// Every applied block owns its source entries, including reduced ones: a
	// deleted block must not resurrect the raw messages it replaced.
	const blockByEntry = new Map<string, ProjectionBlock>();
	const reducedApplied = new Set<number>();
	for (const block of applied) {
		if (state.reducedBlocks.has(block.blockId)) reducedApplied.add(block.blockId);
		for (const entryId of block.originalBlockIds) {
			if (!blockByEntry.has(entryId)) blockByEntry.set(entryId, block);
		}
	}

	const alignmentEntries = input.alignmentEntries ?? visible;
	const alignment = alignMessages(
		messages,
		alignmentEntries.map((entry) => ({
			entryId: entry.entryId,
			messages: entry.messages,
		})),
	);
	const toolSlots: ProjectionOutcome["toolSlots"] = new Map();
	const carrierSlots: ProjectionOutcome["carrierSlots"] = new Map();
	if (!alignment.ok) {
		return {
			messages,
			toolSlots,
			carrierSlots,
			owners: [],
			appliedBlockIds: [],
			pendingBlocks: pending,
			omittedEntries: [],
			tagged: 0,
			aligned: false,
		};
	}

	const out: MessageLike[] = [];
	const owners: string[][] = [];
	const cut = new Set(state.cut?.ids);
	let markerEmitted = false;
	const emittedBlocks = new Set<number>();
	const omittedEntries: string[] = [];
	let tagged = 0;
	const totalExpected = alignmentEntries.reduce(
		(sum, entry) => sum + entry.messages.length,
		0,
	);

	// An extra tail can contain another result. Recheck proofs against the
	// actual hook messages, including changes introduced by other plugins.
	const links = new Map<string, string>();
	if (totalExpected === messages.length) {
		for (const { start, calls, order } of toolGroups(visible)) {
			const initiator = visible[start];
			if (blockByEntry.has(initiator.entryId) || cut.has(initiator.entryId)) continue;
			for (const [offset, position] of order.entries()) {
				const result = visible[start + 1 + offset];
				links.set(result.entryId, "#" + initiator.ordinal + (calls.length > 1 ? "/" + (position + 1) : ""));
			}
		}
	}
	const spent = new Map<string, SpentCallRange>();
	if (input.edited?.length && totalExpected === messages.length) {
		const entries = new Map(alignmentEntries.map((e) => [e.entryId, e]));
		for (const range of input.edited) {
			if (range.sourceEntryIds.some((id) => blockByEntry.has(id) || !entries.has(id) || protectedIds.has(id)))
				continue;
			for (const id of range.sourceEntryIds) spent.set(id, range);
		}
	}
	if (
		state.callMarks?.some((t) => t.kind === "message" && t.callGroup) &&
		totalExpected === messages.length
	) {
		let offset = 0;
		const effective = alignmentEntries.map((entry) => {
			const start = offset;
			offset += entry.messages.length;
			return { ...entry, messages: messages.slice(start, offset) };
		});
		for (const range of spentCallRanges(
			effective,
			state.callMarks,
			protectedIds,
			new Set(blockByEntry.keys()),
		)) {
			if (range.sourceEntryIds.every((id) => visibleIds.has(id) && state.reducedEntries.has(id)))
				for (const id of range.sourceEntryIds) spent.set(id, range);
		}
	}

	// Derive pending addresses from the retained branch on every projection.
	// Frozen carriers are replayed by identity, even if a later call reuses an ID.
	const addressed = new Map<string, ProseAddress[]>();
	let pendingAddresses: ProseAddress[] = [];
	const addressesFor = (id: string, canAttach: boolean) => {
		const replay = addressed.get(id) ?? [];
		if (!canAttach || !pendingAddresses.length) return replay;
		const fresh = pendingAddresses;
		pendingAddresses = [];
		return replay.length ? [...replay, ...fresh].sort((a, b) => a.ordinal - b.ordinal) : fresh;
	};
	// Insert after the original exchange even when a later fold hides its anchor.
	// A note never carries an address for another message.
	const notes = new Map<string, Delivered[]>();
	for (const note of state.notes ?? []) {
		const list = notes.get(note.after) ?? [];
		list.push(note);
		notes.set(note.after, list);
	}
	const appendNotes = (last?: string) => {
		if (!last || !notes.has(last)) return;
		for (const { draft } of notes.get(last)!) {
			owners[out.length] = [draft.note];
			out.push(agentNote(draft));
		}
		notes.delete(last);
	};
	for (let index = 0; index < messages.length; index += 1) {
		if (index && alignment.perIndex[index] !== alignment.perIndex[index - 1])
			appendNotes(alignment.perIndex[index - 1]);
		let message = messages[index];
		const id = alignment.perIndex[index];
		owners[out.length] = id ? [id] : [];
		if (id && cut.has(id)) {
			if (!markerEmitted) {
				markerEmitted = true;
				owners[out.length] = [];
				out.push({
					role: "user",
					content: [{ type: "text", text: state.cut!.marker }],
					timestamp: message.timestamp,
				});
			}
			continue;
		}
		if (index >= totalExpected) {
			out.push(message);
			continue;
		}
		const entryId = alignment.perIndex[index];
		if (!entryId) {
			out.push(message);
			continue;
		}

		// Opaque summaries and hook-only messages are passed through unchanged.
		if (boundaryIds.has(entryId) || !visibleIds.has(entryId)) {
			out.push(message);
			continue;
		}

		const block = blockByEntry.get(entryId);
		if (block) {
			if (block.atEnd && block.originalBlockIds.at(-1) !== entryId) continue;
			if (emittedBlocks.has(block.blockId)) continue;
			emittedBlocks.add(block.blockId);
			if (reducedApplied.has(block.blockId)) continue;
			owners[out.length] = block.originalBlockIds;
			out.push(blockMessage(block, message.timestamp));
			continue;
		}

		const range = spent.get(entryId);
		if (range) {
			omittedEntries.push(entryId);
			owners[out.length] = range.sourceEntryIds;
			if (entryId === range.sourceEntryIds[0])
				out.push({
					role: "user",
					content: [{ type: "text", text: range.summary }],
					timestamp: message.timestamp,
				});
			continue;
		}

		const entry = visibleById.get(entryId);
		const ordinal = entry?.ordinal;
		if (ordinal === undefined) {
			out.push(message);
			continue;
		}

		// Loose alignment ignores signatures and usage. Exclude only an exact
		// Session fragment, before Pi converts it to a standalone encrypted item.
		const api = sourceProtocol(message.api, state.protocolTemplates);
		if (truncatedReasoning(message, api) && entry?.messages.length === 1) {
			const original = input.originals?.get(entryId);
			if (original?.type === "message" && isDeepStrictEqual(message, entry.messages[0]) &&
				isDeepStrictEqual(message, original.message)) {
				skippedReasoning.push(ordinal);
				continue;
			}
		}

		const call = links.get(entryId);
		const link = call ? ` [call ${call}]` : "";
		if (state.reducedEntries.has(entryId)) {
			omittedEntries.push(entryId);
			// The complete group may have folded above. A surviving signed call
			// still needs the exact turn, even for marks applied before upgrade.
			if (state.route && signedAnthropicCall(message, state.route)) {
				out.push(message);
				continue;
			}
			const omittedMarker = `[#${ordinal} omitted]${link}`;
			// Real commentary can equal the marker. Always reduce from the source;
			// text equality alone says nothing about other parts or signatures.
			// A retained native call may still require its original reasoning.
			// A whole group fold earlier in this loop removes both together.
			const blank = blankVisibleText(message, omittedMarker, api);
			if (signedGptStep(message, api) && Array.isArray(message.content) &&
				!(state.selective && native(message, state.selective) && state.reducedReasoning?.has(entryId))) {
				blank.content = message.content.filter(p => p.type === "thinking" || p.type === "toolCall");
			}
			out.push(blank);
			continue;
		}

		if (state.reducedReasoning?.has(entryId)) {
			if (state.selective && native(message, state.selective) && signedGptStep(message, api) && Array.isArray(message.content))
				message = { ...message, content: message.content.filter(p => p.type !== "thinking") };
			else message = releaseReasoning(message, api);
		}
		if (message.role === "assistant") {
			// Zero synthetic mutation on assistant messages: keep model prose byte-exact
			// and carry its ordinal address on the next persistent non-assistant header.
			out.push(message);
			const prose = assistantSlot(message, api);
			if (!prose || message.stopReason === "aborted" || message.stopReason === "error") continue;
			const address: ProseAddress = {
				source: entryId, ordinal,
				wrong: prose.selfTag !== String(ordinal) ? prose.selfTag : undefined,
				pseudoNote: hasPseudoNoteTail(prose.text, state.knownWriteIds),
			};
			const carrier = state.delivered?.get(entryId);
			if (carrier) {
				const list = addressed.get(carrier) ?? [];
				list.push(address);
				addressed.set(carrier, list);
			} else {
				pendingAddresses.push(address);
			}
			continue;
		}
		let marker = `[#${ordinal}]${link} `;
		if (message.role === "toolResult") {
			const slot: ToolSlot = { index: out.length, ordinal, source: message, ...(call ? { call } : {}) };
			const addresses = addressesFor(entryId, !!call && (input.switched || !state.frozen?.has(entryId)));
			if (addresses.length) {
				slot.addresses = addresses;
				marker = toolHeader(slot, call ? `[call ${call}]` : undefined);
			}
			toolSlots.set(entryId, slot);
		} else if (message.role === "user" || message.role === "custom") {
			const addresses = addressesFor(entryId, true);
			if (addresses.length) {
				const slot: CarrierSlot = { ordinal, addresses };
				carrierSlots.set(entryId, slot);
				marker = carrierHeader(slot);
			}
		}
		if (!carrierSlots.has(entryId) && markedText(message).startsWith(marker)) {
			out.push(message);
			tagged += 1;
			continue;
		}
		out.push(tagVisibleText(message, marker));
		tagged += 1;
	}

	appendNotes(alignment.perIndex[messages.length - 1]);
	return {
		messages: out,
		owners: owners.slice(0, out.length),
		toolSlots,
		carrierSlots,
		appliedBlockIds: applied.map((block) => block.blockId),
		pendingBlocks: pending,
		omittedEntries,
		...(skippedReasoning.length ? { skippedReasoning } : {}),
		tagged,
		aligned: true,
	};
}
