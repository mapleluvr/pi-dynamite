/**
 * pi-dynamite runtime engine.
 *
 * Owns the host-neutral runtime: it reads a Pi session through a per-call
 * `HostView`, keeps its own sidecar record store, decides triggers, and produces
 * the projected request. The extension entry (`index.ts`) adapts Pi's APIs to
 * `HostView`, so this module remains testable without a running agent.
 *
 * Semantics follow docs/ctx-runtime-model.md: queued work changes requests only
 * when a trigger applies it; `/ctx-flush` can force that trigger.
 */

import { bindProtocol, protocol, wireScope, protocolLabel, sourceProtocol } from "./protocol.ts";
import { existsSync } from "node:fs";
import { adopt, replacement, type Replacement } from "./replacement.ts";
import { SessionJournal, journalPath, previewJournal, inspectJournal, digest } from "./journal.ts";
import { AdmissionError, admitRequest, type Route } from "./admission.ts";
import { budgetAdvice, budgetReport, canInferInput, outputBudget, type OutputBudget } from "./output-budget.ts";
import { capacityReport, type OutputFit } from "./provider-capacity.ts";
import { anthropic, google, object } from "./transcript.ts";
import type { Admission, CleanupLanding, CutRecord, PauseRecord } from "./store.ts";
import { stableHints, type PrefixDecision } from "./vendor/step-feedback.js";
import { PiReader } from "./reader.ts";
import type { PairSubmission } from "./vendor/tool-pairs.js";
import { pairView, pairProjection, planMarks, entryTarget, type QueueResult } from "./reduction.ts";
import { rawContextText } from "./vendor/context-retrieval.js";
import { materialEvidence, materialRows, resultIds, type MaterialRow } from "./material-review.ts";
import { inventory, needsReview, phaseHint, phases, type Phase, type Remaining } from "./maintenance.ts";
import { signedGoogleStep } from "./google-reasoning.ts";
import { signedGptStep } from "./reasoning.ts";
import { cleanupReview, createRequestPlanner } from "./vendor/application-policy.js";
import { occupancy, retentionWeight, signature, sizingFor, type MeterReceipt } from "./occupancy.ts";
import {
	createStepFeedback,
	requestEvidence,
} from "./vendor/step-feedback.js";
import { feedbackFor, routeKey, type FeedbackModel } from "./feedback.ts";
import { forecastPage } from "./read-results.ts";
import { type DynamiteConfig, readConfig } from "./config.ts";
import {
	compressWindow,
	messageFingerprint,
	type CompressionOutcome,
	type Summarizer,
	type SummaryContext,
} from "./compressor.ts";
import { ancestorIds, type EntryLike, type MessageLike, sameMessage, tagVisibleText, toolHeader } from "./entries.ts";
import { blockReadiness, coveredEntryIds, project, type LegacyDisplay, type ProjectionOutcome } from "./projection.ts";
import { type ContextUsageLike, type QueueTarget, type QueueItemState, plannerWindow, policyRange, selectTriggerTargets, workingTargetLabel } from "./queue.ts";
import {
	buildSnapshot,
	candidates as candidateBlocks,
	committedBlocks,
	projectionBlocks,
	projectionState,
	type Snapshot,
	surveyFor,
} from "./snapshot.ts";
import {
	appendRecords,
	type BlockRecord,
	dynamiteSessionsRoot,
	findStoreFiles,
	foldRecords,
	makeHeader,
	modelTimeline,
	newRecordId,
	readRecords,
	type ReduceRecord,
	type RunRecord,
	type SessionIdentityInput,
	type StoreRecord,
	type TriggerCause,
	type CursorRecord,
	totalUsage,
} from "./store.ts";
import { applyWrites, agentNote, foldWrite, newerEvidence, receipt as noteReceipt, submitWrite, type WriteInput } from "./notes.ts";
import { workingHistory, excerpt, safeLocalText, type HistoryView } from "./working-history.ts";
import { formatTarget, parseTags, type TagTarget } from "./tags.ts";
import {
	contextStepsBefore,
	selectCompressionWindows,
	type CompressionWindow,
	type WindowEntry,
	windowMessages,
} from "./window.ts";

type RequestGauge = {
	settings: string;
	before: number;
	after?: number;
	notes: string[];
	ready: number;
	waiting: DynamiteStatus["queue"]["waiting"];
	pairs: number;
};

function gaugeScope(view: HostView, config: DynamiteConfig) {
	return digest([config, view.feedbackScope, view.feedbackModel && routeKey(view.feedbackModel),
		view.endpoint, view.contextWindow, view.maxTokens]);
}

function waitingReasons(items: QueueItemState[]) {
	const waiting: DynamiteStatus["queue"]["waiting"] = {};
	for (const { reason } of items) if (reason) waiting[reason] = (waiting[reason] ?? 0) + 1;
	return waiting;
}

export type NotifyLevel = "info" | "warning" | "error";

/** Static host facts, fixed when the extension is loaded. */
export type HostBase = {
	/** Production Pi uses SQLite. The detached compatibility harness supplies legacy fixtures. */
	storage?: "sqlite";
	/** Host agent dir (the base of `dynamite/`). */
	agentDir: string;
	/** Extension version, recorded in the store header. */
	version: string;
	/** Injectable clock (tests). */
	now?: () => string;
};

/** Host facts that only exist while a hook or command is running. */
export type HostView = {
	feedbackModel?: FeedbackModel;
	contextWindow?: number;
	maxTokens?: number;
	endpoint?: string;
	canReduce?: boolean;
	canCompress?: boolean;
	feedbackScope?: string;
	toolDeclarations?: readonly unknown[];
	session: () => SessionIdentityInput;
	/** Current host leaf entry id (store anchoring). */
	leafId: () => string | null;
	/** All file entries in file order (stable ordinals). */
	fileEntries: () => EntryLike[];
	/** Entries the host would materialize for the current leaf. */
	contextEntries: () => EntryLike[];
	/** Host entry → request messages. */
	toMessages: (entry: EntryLike) => MessageLike[];
	/** Canonical Pi projection messages; raw messages still determine ordinals. */
	toContextMessages?: (entry: EntryLike) => MessageLike[];
	usage: () => ContextUsageLike | undefined;
	notify: (message: string, level?: NotifyLevel) => void;
};

export type { QueueResult } from "./reduction.ts";

export type CompressionModelAttempt = {
	summarize: Summarizer;
	model: { provider: string; id: string };
};

/** Everything an async compression batch needs from the host. */
export type CompressionTrigger = CompressionModelAttempt & {
	/** Ordered fallbacks after the primary compressor. */
	fallbacks?: CompressionModelAttempt[];
	/** Calls per model for each fixed window, including its first call. */
	attemptsPerModel?: number;
};

type FixedWindowPlan = {
	window: CompressionWindow;
	stepRange: { from: number; to: number };
	context?: SummaryContext;
	windowFingerprint?: string;
	contextFingerprint?: string;
};

/**
 * Called after projection with the config in force and the snapshot that was
 * already built for this request. Returning a trigger starts one async run with
 * that same snapshot, so a request needs one snapshot, not two.
 */
export type CompressionStarter = (
	config: DynamiteConfig,
	snapshot: Snapshot,
) => CompressionTrigger | undefined;

export type FlushResult = { ok: boolean; message: string };

type Reading = ReturnType<typeof occupancy>;
type Waiting = NonNullable<QueueItemState["reason"]>;

/** Read model without messages, provider item IDs or meter callbacks. */
export type DynamiteStatus = {
	materials: MaterialRow[];
	remaining?: Remaining;
	output?: OutputBudget;
	phases: Phase[];
	occupancy?: { tokens: number; percent?: number; contextWindow?: number; state: string; radius?: number };
	meter: Pick<Reading, "signedTokens" | "foreignSteps" | "reported" | "accepted" | "gain" | "lastReview" |
		"imageBudget" | "possibleReasoningDrop" | "material" | "fixed" | "toolTokens"> & ReturnType<Reading["composition"]> & {
		text: string;
		toolBasis?: "wire" | "loadout";
		removed?: { items: number; partial: number; tail: number; bound?: number };
	};
	changes: {
		blocks: number; pairs: number; protectedPairs: number;
		writes: { id: string; version: string; revision: number; tokens: number; ready: boolean }[];
		readyReasoning: number; appliedReasoning: number;
		landing?: CleanupLanding;
		key?: string; preview?: number; exposed?: number; hold?: boolean; last?: string;
	};
	/** Committed blocks and the step the cursor has compressed through. */
	blocks: { count: number; throughStep: number };
	/** Reduce targets still waiting for a trigger. */
	queue: { count: number; tokens: number; ready: number; waiting: Partial<Record<Waiting, number>> };
	compression: "idle" | "in flight";
	/** Most recent compression run, when the ledger holds one. */
	lastRun?: {
		outcome: RunRecord["outcome"];
		stepRange?: string;
		input: number;
		output: number;
	};
	/** Details stay in the explicit full report. */
	lastFailure: boolean;
};

const NOTIFY_THROTTLE_MS = 60_000;

/**
 * How often one unchanged window may be tried before it waits for a cooldown.
 * Without this, a permanently failing window (bad model, auth error, rejected
 * summary) would re-run on every single request.
 */
const MAX_WINDOW_ATTEMPTS = 3;

/** How long a window waits after `MAX_WINDOW_ATTEMPTS` failures. */
const WINDOW_RETRY_COOLDOWN_MS = 10 * 60_000;

/**
 * Hard ceiling for one summarizer call. A hung provider must not keep the
 * session's compression slot busy forever.
 */
const COMPRESSION_TIMEOUT_MS = 5 * 60_000;

// A change of tokenizer settings alone never establishes a cache break.
// SQLite already records the actual route, scoped to the current branch.
function modelTransition(last: Admission | undefined, active?: FeedbackModel) {
	if (!last?.route || !active || last.route === routeKey(active)) return;
	const prior = JSON.parse(last.route);
	if (!Array.isArray(prior) || prior.length !== 3 || !prior.every(s => typeof s === "string" && s))
		throw Error("Invalid stored route; inspect the Session journal");
	return { switched: last.outcome === "sent" && prior[1] !== active.model };
}

function activeReplacements(snapshot: Snapshot) {
	return [...snapshot.state.blocks.values()].flatMap(b =>
		b.change && !snapshot.state.retiredBlockIds.has(b.blockId) ? b.originalBlockIds : []);
}

export class DynamiteRuntime {
	private journal?: SessionJournal;
	private sizing?: ReturnType<typeof sizingFor>;
	private completeMeter?: (reply: MessageLike) => MeterReceipt | undefined;
	private sessionKey?: string;
	// Observation only. Never reuse the projection itself, or this readout
	// for admission, editing, approval, budgeting or prefix decisions.
	private lastGauge?: { request: string; gauge: RequestGauge };
	private delivery?: {
		gauge?: RequestGauge;
		snapshot: Snapshot;
		projected: ProjectionOutcome;
		residentTokens: number;
		prepareMeter: ReturnType<ReturnType<typeof occupancy>["prepare"]>;
		replay?: ReturnType<typeof sizingFor>["replay"];
		legacyTagsThrough: string | null;
		legacyAppliedCount: number;
		route?: string;
		endpointHash?: string;
		added: PrefixDecision[];
		remove: string[];
		staged: StoreRecord[];
		source: string;
		version?: number;
		start?: () => void;
		ready: boolean;
	};

	private source(snapshot: Snapshot, config: DynamiteConfig) {
		return digest([
			snapshot.identity,
			snapshot.leafId,
			snapshot.alignmentEntries,
			[...snapshot.ordinals],
			config,
		]);
	}
	private prepared?: Admission;
	private budgetWarning?: string;

	private storage(session: SessionIdentityInput) {
		if (this.base.storage !== "sqlite") return undefined;
		if (this.shutDown) throw Error("Inactive Dynamite Session");
		const key = JSON.stringify(session);
		if (this.journal && this.sessionKey !== key)
			throw Error("Session switched during projection; reopen the session");
		this.sessionKey = key;
		this.journal ??= new SessionJournal({ agentDir: this.base.agentDir, ...session }, this.base.version);
		this.journal.check();
		return this.journal;
	}

	private inspectionJournal(session: SessionIdentityInput) {
		if (this.journal || this.shutDown || this.base.storage !== "sqlite") return this.storage(session);
		return previewJournal({ agentDir: this.agentDir, ...session });
	}

	// An admitted attempt supersedes a stop even if the user later navigates
	// back above its anchor. A branch-local fold could resurrect a spent grant.
	lastTransport(view: HostView, inspectOnly = false): Admission | PauseRecord | undefined {
		const session = view.session();
		if (!this.journal && (!session.sessionFile ||
			!existsSync(journalPath(this.agentDir, session.sessionId)))) return;
		const records = (inspectOnly ? this.inspectionJournal(session) : this.storage(session))?.records ?? [];
		for (let i = records.length - 1; i >= 0; i--) {
			const row = records[i];
			if (row.type === "pause" || row.type === "admission") return row;
		}
	}

	isLatestPause(record: PauseRecord) {
		return this.journal?.records.at(-1) === record;
	}

	recordPause(view: HostView, record: PauseRecord) {
		const journal = this.storage(view.session());
		if (!journal || this.prepared || view.leafId() !== record.atHostEntryId)
			throw Error("Unconfirmed request or changed Session; inspect before continuing.");
		journal.append([record]);
	}

	clearAuthorization() {
		this.authorization = undefined;
	}

	/** The transport can still abort after this hook. Do not report a sent request until a response. */
	lastEstimate?: number;
	private authorization?: { key: string; nextUser: boolean; target?: number };
	authorizeCut(view: HostView, nextUser = false, target?: number) {
		const s = this.snapshot(view, this.config(view));
		this.authorization = { key: JSON.stringify([s.identity, s.leafId]), nextUser, target };
	}

	private cutAuthorized(snapshot: Snapshot) {
		const approval = this.authorization;
		const leaf = snapshot.leafId ? snapshot.byId.get(snapshot.leafId) : undefined;
		const approved = (id?: string | null) => approval?.key === JSON.stringify([snapshot.identity, id]);
		return (
			approved(snapshot.leafId) ||
			!!(approval?.nextUser && leaf?.message?.role === "user" && approved(leaf.parentId))
		);
	}

	admit(view: HostView, payload: unknown, route: Route, fit?: OutputFit, config = this.config(view)) {
		const delivery = this.delivery;
		if (!delivery) throw Error("Request history differs from the Session. Check extensions that change context before retrying.");
		const { snapshot, projected } = delivery;
		route = bindProtocol(route, config.protocolTemplates);
		const endpointHash = digest(wireScope(route.baseUrl, route));
		if (snapshot.protocolTemplates?.[route.api] !== config.protocolTemplates?.[route.api])
			throw new AdmissionError("PROTOCOL", "Global template changed during projection. Check /ctx-protocol and resume.");
		if ((delivery.route && delivery.route !== routeKey(route)) ||
			(delivery.endpointHash && delivery.endpointHash !== endpointHash))
			throw Error("Model or endpoint changed during projection. Retry on the selected route.");
		const authorized = this.cutAuthorized(snapshot);
		const cutTarget = authorized ? this.authorization?.target : undefined;
		this.authorization = undefined;
		const replay = sizingFor(config, view, this.agentDir, this.sizing).replay;
		if (replay !== delivery.replay) throw Error("Reasoning replay changed. Retry on the selected route.");
		if (replay === "current_turn" && object(payload)) {
			if (payload.reasoning != null && !object(payload.reasoning))
				throw Error("Cannot apply current_turn to this request. Restore Default replay in /dynamite route.");
			payload = { ...payload, reasoning: { ...(payload.reasoning ?? {}), context: "current_turn" } };
		}
		const result = admitRequest({
			payload,
			route,
			config,
			projected,
			snapshot,
			authorized,
			cutTarget,
			ready: delivery.ready,
			appending: delivery.staged.some(r => r.type === "write" && r.op === "apply"),
			timestamp: this.now(),
		});
		if (fit) {
			if (!object(result.payload) || digest([route, result.payload]) !== fit.fingerprint)
				throw new AdmissionError("RETRY_CHANGED", "Request changed since the provider refusal. Inspect it before continuing.");
			result.payload = { ...result.payload, [fit.field]: fit.value };
		}
		this.lastEstimate = result.tokens;
		const complete = result.cut || delivery.route !== routeKey(route) ? undefined : delivery.prepareMeter(result.payload);
		this.requestPrepared(view, result.cut, {
			tokens: result.tokens,
			endpointHash,
			outputLimit: fit?.value ?? result.outputLimit,
			budget: { window: route.contextWindow, max: route.maxTokens, fitted: fit ? true : undefined,
				projected: result.cut ? undefined : delivery.residentTokens },
			route: routeKey(route),
		});
		this.completeMeter = complete;
		if (this.journal && !result.cut && !fit && canInferInput(protocol(route), route.contextWindow, route.maxTokens, result.outputLimit)) {
			const output = outputBudget(this.journal.records, snapshot.byId, snapshot.leafId, { ...view, feedbackModel: route });
			if (output && (output.signal === "capacity" || output.signal === "mismatch")) {
				const key = JSON.stringify([snapshot.path, routeKey(route), endpointHash, output.signal]);
				if (key !== this.budgetWarning)
					this.notifyThrottled(view, budgetAdvice(output) + " See /ctx-check.", "warning");
				this.budgetWarning = key;
			} else this.budgetWarning = undefined;
		} else this.budgetWarning = undefined;
		if (result.cut) {
			this.planner = createRequestPlanner();
			this.feedback = createStepFeedback();
			view.notify(
				`History Cut: ${result.cut.ids.length} earlier entries searchable; input ~${result.tokens} tokens`,
				"warning",
			);
		}
		return result.payload;
	}

	requestPrepared(view: HostView, cut?: CutRecord, metric?: Pick<Admission, "tokens" | "route" | "outputLimit" | "endpointHash" | "budget">) {
		if (!this.delivery) throw Error("Missing aligned request; reopen the Session and retry");
		const { snapshot, added, remove, version, source, staged, start } = this.delivery;
		if (
			view.leafId() !== snapshot.leafId ||
			this.storage(view.session()) !== this.journal ||
			this.journal?.version !== version
		)
			throw Error("Session changed during projection");
		if (this.journal) {
			const config = this.config(view);
			if (this.source(this.snapshot(view, config), config) !== source)
				throw Error("Session content or settings changed during projection. Retry from the current branch.");
		}
		const atHostEntryId = snapshot.leafId,
			timestamp = this.now();
		const record: Admission = {
			...metric,
			legacyTagsThrough: this.delivery.legacyTagsThrough,
			legacyAppliedCount: this.delivery.legacyAppliedCount,
			type: "admission",
			id: newRecordId(),
			request: newRecordId(),
			timestamp,
			atHostEntryId,
			outcome: "prepared",
		};
		const batch: StoreRecord[] = [record, ...staged];
		if (cut) batch.push(cut);
		if (added.length || remove.length) {
			const addresses: [string, string][] = [];
			if (snapshot.signedProse) for (const { entryId } of added) {
				for (const { source } of this.delivery.projected.toolSlots.get(entryId)?.addresses ?? [])
					if (!snapshot.state.addresses.has(source)) addresses.push([source, entryId]);
			}
			batch.push({ type: "prefix", id: newRecordId(), timestamp, atHostEntryId, remove, additions: added,
				...(addresses.length ? { addresses } : {}) });
		}
		this.write(snapshot, batch);
		this.completeMeter = undefined;
		this.prepared = record;
		this.lastGauge = !cut && this.delivery.gauge ? { request:record.request, gauge:this.delivery.gauge } : undefined;
		this.delivery = undefined;
		if (!cut) start?.();
	}

	requestFinished(ok: boolean, reportedInput?: number, refusal?: { window?: number }, reply?: MessageLike) {
		const record = this.prepared;
		const complete = this.completeMeter;
		this.completeMeter = undefined;
		this.prepared = undefined;
		if (!record) return;
		const receipt: Admission = {
			...record, id: newRecordId(), timestamp: this.now(),
			outcome: ok ? "sent" : refusal ? "rejected" : "unknown",
			reportedInput, reportedWindow: refusal?.window,
			meter: ok && reply ? complete?.(reply) : undefined,
		};
		this.journal?.append([receipt]);
		return receipt;
	}

	compression(input: Replacement | { id: string }, view: HostView) {
		const config = this.config(view);
		if (!config.enabled || this.shutDown) throw Error("Inactive Dynamite session");
		const snapshot = this.snapshot(view, config);
		const existing = [...snapshot.state.notes.revisions.values()].find(d => d.compression === input.id);
		if (existing && !("tags" in input)) return { ...noteReceipt(existing, snapshot.state), id: input.id, note: existing.note };
		if ("tags" in input && (existing || /write:/i.test(input.tags))) {
			const parsed = parseTags(input.tags);
			const replaces = parsed.targets.flatMap(t => t.kind === "write" ? [t.entryId] : []);
			if (!input.id.trim() || input.id.length > 128 || Buffer.byteLength(input.replacementText) > 65536 ||
				(input.reason?.length ?? 0) > 2000 || !replaces.length || parsed.invalid.length || replaces.length !== parsed.targets.length ||
				snapshot.state.pairRecords.some(p => p.id === input.id) ||
				[...snapshot.state.blocks.values()].some(b => b.change?.id === input.id))
				throw Error("Use a unique compression id and only applied Write IDs for a note merge");
			const reply = this.queueNote(view, { text: input.replacementText }, input.id, { id: input.id, replaces, reason: input.reason });
			const { tokens: _tokens, ...rest } = reply;
			return { ...rest, id: input.id, note: reply.id };
		}
		if ("tags" in input && this.inFlight.has(snapshot.path))
			throw Error("Compression in flight; inspect its result first");
		const { record, receipt } = replacement(snapshot, input, this.nextBlockId(snapshot), this.now());
		if (record) this.write(snapshot, [record]);
		return receipt;
	}

	private feedback = createStepFeedback();
	private planner = createRequestPlanner();
	private readonly notifications = new Map<string, number>();
	private readonly base: HostBase;
	/** Set by the host's session-shutdown hook; see `shutdown()`. */
	private shutDown = false;
	/** Store paths with a compression run in flight (one run per session). */
	private readonly inFlight = new Set<string>();
	/** Failed windows retain their original ranges and messages across hook retries. */
	private readonly pendingCompressionPlans = new Map<
		string,
		FixedWindowPlan[]
	>();
	/** Retry gate per store path (see `windowGate`). */
	private readonly attempts = new Map<
		string,
		{ signature: string; count: number; retryAfterMs: number }
	>();

	constructor(base: HostBase) {
		this.base = base;
	}

	get agentDir(): string {
		return this.base.agentDir;
	}

	/**
	 * A detached SQLite writer must never publish a late summary, retry the
	 * model, or reach for a replaced extension context.
	 */
	shutdown(): void {
		this.shutDown = true;
		this.delivery = undefined;
		this.prepared = undefined;
		this.completeMeter = undefined;
		this.sizing = undefined;
		this.reads.close();
		this.journal?.close();
	}

	// ------------------------------------------------------------------ context

	private legacyDisplay(snapshot: Snapshot, switched: boolean) {
		const last = snapshot.state.lastAdmission;
		// Legacy receipts predate self-tag slots. Keep the same anchor across
		// subsequent appends; a confirmed model switch can rebuild the prefix.
		const legacyTagsThrough = !last || switched ? null
			: last.legacyTagsThrough === undefined ? last.atHostEntryId : last.legacyTagsThrough;
		const legacyAppliedCount = switched ? 0 : snapshot.state.legacyAppliedCount;
		const legacy = {
			legacyTags: legacyTagsThrough ? ancestorIds(snapshot.byId, legacyTagsThrough) : undefined,
			legacyCallMarkers: legacyAppliedCount
				? new Set(snapshot.state.applied.slice(0, legacyAppliedCount)
					.flatMap(t => t.kind === "message" ? [t.entryId] : []))
				: undefined,
		};
		return { legacy, legacyTagsThrough, legacyAppliedCount };
	}

	private measure(snapshot: Snapshot, view: HostView, config: DynamiteConfig, first?: ProjectionOutcome,
		records = this.journal?.records ?? []) {
		const switched = !!modelTransition(snapshot.state.lastAdmission, view.feedbackModel)?.switched;
		const projection = first ?? this.projectOnce(snapshot,
			snapshot.alignmentEntries.flatMap(e => e.messages), this.legacyDisplay(snapshot, switched).legacy);
		this.sizing = sizingFor(config, view, this.agentDir, this.sizing);
		return occupancy(view, snapshot, this.sizing, projection, records, switched);
	}

	/** Side-effect-free preview shared by the request planner and the workbench. */
	private readyProjection(snapshot: Snapshot, messages: MessageLike[], legacy: LegacyDisplay, first: ProjectionOutcome, forecast = false) {
		const survey = surveyFor(snapshot, committedBlocks(snapshot), forecast);
		const blocks = candidateBlocks(snapshot);
		const targets = selectTriggerTargets(survey.items);
		const pairs = pairProjection(snapshot);
		const pairIds = pairs.ready;
		let after = first;
		if (blocks.length || targets.length || pairIds.length) {
			const state = {
				...snapshot.state,
				applied: [...snapshot.state.applied, ...targets],
				appliedPairIds: new Set([...snapshot.state.appliedPairIds, ...pairIds]),
				committedBlockIds: adopt(snapshot.state, blocks),
			};
			const writes = applyWrites(snapshot, forecast);
			if (writes) {
				// Only the pending and delivered maps change during application.
				state.notes = { ...state.notes, queued: new Map(state.notes.queued), delivered: new Map(state.notes.delivered) };
				for (const event of writes) foldWrite(state.notes, event);
			}
			after = this.projectOnce({ ...snapshot, state }, messages, legacy);
		}
		return { survey, blocks, targets, pairs, pairIds, after };
	}

	private prefixPolicy(
		reading: Reading, after: ProjectionOutcome, config: DynamiteConfig, switched: boolean, converting: boolean,
	) {
		const route = reading.sizing.route;
		const limit = config.tokenProfiles?.find(p => route && routeKey(p) === routeKey(route))?.hardInputTokens;
		const window = plannerWindow(config.threshold, reading.contextWindow);
		// Only a compatible window or an explicit cap ends a hold early.
		const review = !switched && !converting ? reading.prefixReview(after,
			Math.min(limit ?? Infinity, window ?? Infinity)) : undefined;
		return { window, review };
	}

	/** Context hook: returns the messages the provider should receive. */
	onContext(messages: MessageLike[], view: HostView, startCompression?: CompressionStarter): MessageLike[] {
		this.delivery = undefined;
		const config = this.config(view);
		if (!config.enabled) {
			this.planner = createRequestPlanner();
			this.feedback = createStepFeedback();
			return messages;
		}

		const snapshot = this.snapshot(view, config);
		const last = snapshot.state.lastAdmission;
		const transition = modelTransition(last, view.feedbackModel);
		const switched = transition?.switched === true;
		const { legacy, legacyTagsThrough, legacyAppliedCount } = this.legacyDisplay(snapshot, switched);
		const first = this.projectOnce(snapshot, messages, legacy);
		if (!first.aligned) {
			this.planner = createRequestPlanner();
			this.feedback = createStepFeedback();
			this.notifyThrottled(
				view,
				"request does not match session entries; projection skipped for this call",
				"warning",
			);
			return messages;
		}

		const { survey, blocks, targets, pairIds, after } = this.readyProjection(snapshot, messages, legacy, first);
		const reading = this.measure(snapshot, view, config, first);
		const { profile, scope } = reading.sizing;
		if (after !== first) reading.bind(after);
		const evidence = requestEvidence(reading.entries, reading.verified);
		const converting = this.cutAuthorized(snapshot);
		const { window, review } = this.prefixPolicy(reading, after, config, switched, converting);
		const hold = !!review?.held;
		const policy = policyRange(config, reading.contextWindow);
		// Resolve percentage mode once for this model window. A higher input once
		// accepted by the provider can inform capacity, never move this trigger.
		const threshold = policy && config.threshold.mode === "percentage"
			? { mode: "tokens" as const, tokens: policy.trigger } : config.threshold;
		const decision = this.planner({
			// On leaving a protected hold, compare pressure afresh. Reusing
			// the held planner's empty ready set could restart the wait forever.
			scope: digest([snapshot.path, scope, view.feedbackScope, reading.retentionKey, hold]),
			prefixInvalidated: switched,
			entries: snapshot.visible,
			evidence,
			current: first.messages,
			after: hold ? first.messages : after.messages,
			weight: reading.weight,
			usage: { tokens: reading.tokens, contextWindow: window },
			config: { threshold, queueThresholdTokens: config.queueThresholdTokens },
			blocks: hold ? [] : blocks,
			targets: hold ? [] : targets.map(entryTarget),
			pairIds: hold ? [] : pairIds,
			queued: survey.queuedTokens,
		});

		const preview = after === first ? reading.tokens : reading.projectedTokens(after);
		let projected = first;
		let current = snapshot;
		const staged: StoreRecord[] = [];
		// An authorized conversion can use the normal projection machinery
		// before the provider generates its native call and reasoning records.
		if (decision.apply || converting) {
			// The final payload may still be refused. Stage the trigger with its
			// prefix and optional History Cut for one Session transaction.
			const committed = this.commitTrigger(
				view,
				snapshot,
				converting ? "flush" : decision.cause,
				survey,
				{ before: reading.tokens, projected: preview, policy },
				converting ? undefined : decision.reason,
				this.journal ? staged : undefined,
			);
			if (committed.changed) {
				// Re-project so the triggering request already carries the substitution.
				current = this.snapshot(view, config, staged);
				const second = this.projectOnce(current, messages, legacy);
				if (!second.aligned) {
					this.feedback = createStepFeedback();
					return messages;
				}
				projected = second;
				reading.bind(projected);
			}
		}

		const start = () => {
			if (!startCompression || (this.journal && !current.state.managed)) return;
			const trigger = startCompression(config, current);
			if (trigger) void this.startCompression(view, trigger, current);
		};
		if (!this.journal) start();
		// An unbound tail can contain a new input or another extension's output.
		const alignedCount = current.alignmentEntries.reduce((n, entry) => n + entry.messages.length, 0);
		if (alignedCount !== messages.length) {
			this.feedback = createStepFeedback();
			return projected.messages;
		}
		const applied = projected.appliedBlockIds.map((id) => current.state.blocks.get(id)!);
		const hidden = coveredEntryIds(applied);
		for (const id of projected.omittedEntries) hidden.add(id);
		const remind = config.reviewTools !== false && view.canReduce !== false;
		// A committed batch is already reflected in the current projection.
		// A waiting batch only contributes its net savings, never its raw queue weight.
		const residentTokens = projected === first ? reading.tokens : reading.projectedTokens(projected);
		const range = converting ? undefined : policy;
		const cleanup = cleanupReview(range,
			residentTokens, projected === first ? reading.tokens - preview : 0);
		const proposed = new Map(this.feedback({
			materials: remind ? materialEvidence(current, projected, reading, view) : undefined,
			...profile,
			trustUsage: reading.verified,
			protectedIds: current.protectedIds,
			resume: true,
			cleanup, residentTokens,
			pressure: converting || cleanup ? undefined : decision.pressure,
			targetReview: converting || !decision.targetReview ? undefined : {
				...decision.targetReview, current: residentTokens, ready: reading.tokens - preview,
			},
			showTokenHints: config.showTokenHints,
			scope: JSON.stringify([
				current.identity.sessionId,
				scope,
				view.feedbackScope,
				cleanup?.trigger, cleanup?.goal,
				config.tokenProfiles,
				profile.status,
				projected.appliedBlockIds,
				[...projectionState(current).reducedBlocks],
				[...current.state.appliedPairIds],
			]),
			entries: reading.entries,
			hidden,
			pending: new Set([
				...pairProjection(current).occupied,
				...current.state.pending.flatMap(t => t.kind === "block" ? [] : [t.entryId]),
				...activeReplacements(current),
			]),
			remind,
		}));
		// The shared feedback formatter treats any supplied encoder as exact.
		// Mark only newly proposed proxy counts; keep the frozen prefix intact.
		if (profile.empirical) for (const [id, hint] of proposed) {
			proposed.set(id, hint.replace(/\[(text|args #\d+\/\d+) (\d+) tok\]/g, "[$1 ~$2 tok]"));
		}
		// Freeze the entire result header, including a missing link. A later
		// call can reuse an ID and change what can be inferred from history.
		for (const [entryId, { call }] of projected.toolSlots) {
			if (!call) continue;
			const hint = proposed.get(entryId);
			const address = call.includes("/") ? call : call + "/1";
			if (hint?.includes(`[args ${address} `)) continue;
			proposed.set(entryId, hint ? `[call ${call}] ${hint}` : `[call ${call}]`);
		}
		const prior = new Map(switched ? undefined : current.state.prefix);
		let changed = false;
		for (const { entryId } of current.visible) {
			changed ||= hidden.has(entryId) && prior.has(entryId);
			if (changed) prior.delete(entryId);
		}
		const { hints, added } = stableHints(current.visible, proposed, hidden, prior);
		// Attach only to a newly admitted, ordinary review carrier. Reuse the
		// shared cadence and freeze the complete header in the same transaction.
		if (remind && view.canCompress && needsReview(cleanup) && !this.inFlight.has(current.path)) {
			const carrier = added.find(row => row.hint.includes("[review ") && projected.toolSlots.has(row.entryId));
			if (carrier) {
				const remaining = projected === first ? after : projected;
				const size = projected === first ? preview : residentTokens;
				const options = phases(current, inventory(current, remaining, reading, size), cleanup);
				const hint = phaseHint(options, config.showTokenHints !== false, size, cleanup.phase, prior);
				if (hint) {
					// A tiny individual pick can coexist with a very large gap.
					carrier.hint = carrier.hint.replace("[review ", hint + " [review ");
					hints.set(carrier.entryId, carrier.hint);
				}
			}
		}
		const remove = [...current.state.prefix.keys()].filter((id) => !prior.has(id));
		// Apply hints to the aligned request slots without a second full projection.
		for (const [entryId, slot] of projected.toolSlots) {
			const hint = hints.get(entryId);
			if (!hint && !slot.call && !slot.addresses) continue;
			if (slot.addresses) slot.hint = hint;
			projected.messages[slot.index] = tagVisibleText(slot.source, toolHeader(slot, hint));
		}
		this.delivery = {
			gauge: projected === first && after.aligned ? {
				settings: gaugeScope(view, config), before: reading.tokens, after: after === first ? undefined : preview,
				ready: targets.length, waiting: waitingReasons(survey.items), pairs: pairIds.length,
				notes: after.owners.flat().filter(id => id.startsWith("Write:")),
			} : undefined,
			snapshot: current,
			projected,
			residentTokens,
			replay: reading.sizing.replay,
			prepareMeter: reading.prepare(projected.messages, review, range && {
				trigger: range.trigger, goal: range.goal, before: reading.tokens,
				projected: preview, applied: projected !== first,
			}),
			legacyTagsThrough,
			legacyAppliedCount,
			route: view.feedbackModel && routeKey(view.feedbackModel),
			endpointHash: view.endpoint === undefined ? undefined : digest(wireScope(view.endpoint, reading.sizing.route)),
			added,
			remove,
			staged,
			source: this.source(current, config),
			ready: !converting && !decision.apply && !!(targets.length || pairIds.length || blocks.length),
			version: this.journal?.version,
			start: this.journal ? start : undefined,
		};
		return projected.messages;
	}

	private readonly reads = new PiReader();

	queueNote(view: HostView, input: WriteInput, request: string, merge?: { id: string; replaces: string[]; reason?: string }) {
		const config = this.config(view);
		if (!config.enabled || this.shutDown) throw Error("Inactive Dynamite session");
		const s = this.snapshot(view, config);
		// Providers may recycle call IDs on a later Assistant step. Parallel
		// results and Codemode bookkeeping may move the leaf within this step.
		let owner: string | undefined;
		for (let i = s.alignmentEntries.length - 1; !merge && i >= 0; i--) {
			const entry = s.alignmentEntries[i];
			if (entry.messages.every(m => m.role === "toolResult")) continue;
			if (entry.messages.some(m => m.role === "assistant" && Array.isArray(m.content) &&
				m.content.some(p => p.type === "toolCall" && (p.name === "codemode" || p.id === request))))
				owner = entry.entryId;
			break;
		}
		const invocation = merge ? "merge:" + request : "write:" + JSON.stringify([owner, request]);
		const { record, draft } = submitWrite(s, input, invocation, this.now(), merge);
		const tokens = this.sizing!.weight(agentNote(draft));
		if (record) {
			this.write(s, [record]);
			foldWrite(s.state.notes, record);
		}
		return { ...noteReceipt(draft, s.state), tokens };
	}

	history(view: HostView, kind: HistoryView, before?: number, limit?: number, tokenLimit?: number) {
		const config = this.config(view);
		if (!config.enabled || this.shutDown) throw Error("Inactive Dynamite session");
		const journal = this.inspectionJournal(view.session());
		const forecast = <T extends object>(data: T) => tokenLimit === undefined ? data :
			forecastPage(data, tokenLimit, feedbackFor(config, view.feedbackModel, this.agentDir));
		// The tool can ask about the request that produced this very call. Any
		// later journal event (even a Write inside this script), different reply
		// or branch, settings change or reopen falls through to live planning.
		if (kind === "status" && this.lastGauge && journal) {
			const { request, gauge } = this.lastGauge;
			const sent = journal.records.at(-1);
			if (sent?.type === "admission" && sent.outcome === "sent" && sent.request === request &&
				sent.meter && gauge.settings === gaugeScope(view, config)) {
				const leaf = view.leafId();
				const entries = view.fileEntries();
				const entry = entries.at(-1)?.id === leaf ? entries.at(-1) : entries.find(e => e.id === leaf);
				if (entry?.message?.role === "assistant" && entry.parentId === sent.atHostEntryId &&
					signature(entry.message) === sent.meter.reply) {
					const {settings:_, ...sample} = gauge;
					return forecast({ ...structuredClone(sample), asOf:"request", awaitingResults:false,
						net: gauge.after === undefined ? 0 : gauge.before - gauge.after });
				}
			}
		}
		const snapshot = this.snapshot(view, config, undefined, journal);
		if (kind !== "preview" && kind !== "status") {
			return workingHistory(snapshot, kind, before, limit, tokenLimit, this.sizing!.profile);
		}
		// Read the current queue, including edits made earlier in the same script.
		// Omit workbench approvals, material suggestions and usage diagnostics.
		const { first, after, survey, blocks:ready, targets, pairIds, meter } =
			this.forecast(snapshot, view, config, journal?.records, true);
		const beforeTokens = first.aligned && meter.tokens > 0 ? meter.tokens : undefined;
		let afterTokens: number | undefined;
		if (first.aligned && after.aligned && first !== after) {
			meter.bind(after);
			afterTokens = meter.projectedTokens(after);
		}
		const waiting = waitingReasons(survey.items);
		const writesReady = after !== first && !!applyWrites(snapshot, true);
		const compact = {
			awaitingResults: writesReady && !applyWrites(snapshot),
			before: beforeTokens, after: afterTokens,
			net: afterTokens === undefined ? 0 : (beforeTokens ?? 0) - afterTokens,
			ready: targets.length, waiting, pairs: pairIds.length,
			notes: after.owners.flat().filter(id => id.startsWith("Write:")),
		};
		if (kind === "status") return forecast({ ...compact, asOf:"current" });
		const evidence = newerEvidence(snapshot);
		const summaries = [...snapshot.state.blocks.values()].filter(b => !snapshot.state.committedBlockIds.has(b.blockId) && !snapshot.state.retiredBlockIds.has(b.blockId) && b.verified);
		return forecast({
			...compact,
			marks: survey.items.slice(-32).map(({ target:t, reason }) => ({
				id:t.kind === "block" ? "Compaction:"+t.blockId : t.kind === "write" ? t.entryId :
					(t.kind === "reasoning" ? "Reasoning:" : "#") + snapshot.ordinals.get(t.entryId),
				state:reason ?? "ready" })),
			phases: after.appliedBlockIds.map(id=>"Compaction:"+id),
			replacing: ready.map(b => "Compaction:"+b.blockId),
			waitingSummaries: summaries.filter(b => !ready.includes(b)).map(b => "Compaction:"+b.blockId),
			remainingMarks: Math.max(0, survey.items.length - 32),
			writes: [...snapshot.state.notes.queued.values()].map(draft => {
				const newer = evidence.get(draft.atHostEntryId);
				return { id: draft.note, version: draft.id, revision: draft.revision, ready: writesReady,
					tokens: meter.weight(agentNote({ ...draft, newer })), newer,
					key: draft.key, replaces: draft.replaces, text: excerpt(draft.text) };
			}),
			tail: after.messages.slice(-4).map(m => excerpt(rawContextText(m))),
		});
	}

	/** An explicit local read never takes a writer or enters the model history. */
	localHistory(view: HostView, input: { tag: number } | { id: string; version: string }) {
		const config = this.config(view);
		if (!config.enabled || this.shutDown) throw Error("Inactive Dynamite session");
		const s = this.snapshot(view, config, undefined, this.inspectionJournal(view.session()));
		const reader = this.reads.open(s, view, config);
		let page = reader.expand(input);
		const parts = [page.text];
		while (page.nextOffset !== null) {
			if (!page.text || page.nextOffset <= page.offset) throw Error("Source unavailable");
			page = reader.expand({ id: page.id, version: page.version, offset: page.nextOffset });
			parts.push(page.text);
		}
		return safeLocalText(parts.join(""));
	}

	reader(view: HostView) {
		const config = this.config(view);
		if (!config.enabled || this.shutDown) throw Error("Inactive Dynamite session");
		return this.reads.open(this.snapshot(view, config), view, config);
	}

	public pairChange(input: PairSubmission | { id: string }, view: HostView) {
		const config = this.config(view);
		if (!config.enabled || this.shutDown) throw Error("Inactive Dynamite session");
		const snapshot = this.snapshot(view, config),
			pairs = pairView(snapshot);
		if (!("edits" in input)) return pairs.receipt(input.id) ?? this.compression(input, view);
		if ([...snapshot.state.notes.revisions.values()].some(d => d.compression === input.id) ||
			[...snapshot.state.blocks.values()].some((b) => b.change?.id === input.id))
			throw Error("Compression identity reused");
		const { receipt, record } = pairs.submit(input, this.now());
		if (record) this.write(snapshot, [record]);
		return receipt;
	}

	// ------------------------------------------------------------------- reduce

	/** Inspect one approved original on demand. Never migrate or claim a writer,
	 * and never expose signatures, thinking blocks, private details or terminal escapes. */
	materialSource(view: HostView, key: string, tag: number) {
		const { snapshot, status } = this.inspect(view, this.config(view));
		const row = status.materials.find(item => item.key === key);
		if (!row || !(row.tag === tag || row.results.includes(tag))) throw Error("Material changed. Reopen Context.");
		const id = snapshot.entryIdByOrdinal.get(tag);
		const entry = id && snapshot.byId.get(id);
		const original = entry && entry.message;
		if (!original || original.role !== (tag === row.tag ? "assistant" : "toolResult"))
			throw Error("Source unavailable.");
		const { role, content } = original;
		return safeLocalText(rawContextText({ role, content }));
	}

	/** Re-resolve the exact approved item under the writer. No lookup by ordinal alone. */
	queueMaterial(view: HostView, key: string, action: "group" | "reasoning" | "results") {
		const config = this.config(view);
		this.storage(view.session());
		const { snapshot, status } = this.inspect(view, config);
		const row = status.materials.find(item => item.key === key);
		if (!row || (action === "reasoning" && !row.selective)) throw Error("Material changed. Reopen Context.");
		if (action !== "group" && action !== "results" && action !== "reasoning") throw Error("Unknown material action.");
		const tags = action === "results" ? row.remaining.slice(1) : row.remaining;
		const targets: TagTarget[] = action === "reasoning" ? [{ kind: "reasoning", ordinal: row.tag }] :
			tags.map(ordinal => ({ kind: "message", ordinal }));
		if (!targets.length) throw Error("No remaining results.");
		return this.queueTargets(targets, "user", view, config, snapshot);
	}

	/** Queues reduce targets coming from `/ctx-reduce` or the model-side tool. */
	reduce(
		targets: readonly TagTarget[],
		source: "user" | "model",
		view: HostView,
		reason?: string,
	): QueueResult {
		const config = this.config(view);
		return this.queueTargets(targets, source, view, config, this.snapshot(view, config), reason);
	}

	private queueTargets(targets: readonly TagTarget[], source: "user" | "model", view: HostView,
		config: DynamiteConfig, snapshot: Snapshot, reason?: string): QueueResult {
		const results = resultIds(snapshot);
		const covered = coveredEntryIds(projectionBlocks(committedBlocks(snapshot)));
		const paired = pairProjection(snapshot).occupied;
		const reserved = candidateBlocks(snapshot).filter((b) => b.change);
		const changing = new Set(reserved.flatMap((b) => b.change!.replaces));
		const reservedIds = new Set(reserved.flatMap((b) => b.originalBlockIds));
		const candidates: QueueResult["accepted"] = [];
		const rejected: QueueResult["rejected"] = [];

		for (const target of targets) {
			if (target.kind === "write") {
				const label = target.entryId;
				if (!snapshot.state.notes.delivered.has(label) ||
					[...snapshot.state.notes.queued.values()].some(d => d.replaces?.includes(label)))
					rejected.push({ label, reason: "Write unavailable or reserved by a merge" });
				else candidates.push({ label, target });
				continue;
			}
			if (target.kind !== "block") {
				const label = formatTarget(target);
				const entryId = snapshot.entryIdByOrdinal.get(target.ordinal);
				if (!entryId) rejected.push({ label, reason: "unknown ordinal" });
				else if (!snapshot.visibleIds.has(entryId))
					rejected.push({ label, reason: "not in current context" });
				else if (snapshot.boundaryIds.has(entryId))
					rejected.push({
						label,
						reason:
							"host summary boundary (/tree navigation or a compaction entry) is never reduced",
					});
				else if (reservedIds.has(entryId)) rejected.push({ label, reason: "pending replacement" });
				else if (paired.has(entryId) && !results.has(entryId))
					rejected.push({ label, reason: "owned by a Tool Pair edit; use ctx_compress to edit it" });
				else if (covered.has(entryId))
					rejected.push({ label, reason: "already covered by a compaction block" });
				else if (target.kind === "reasoning") {
					const entry = snapshot.visible.find(e => e.entryId === entryId);
					const m = entry?.messages.length === 1 && entry.messages[0];
					const route = view.feedbackModel;
					if (!m || !route || m.provider !== route.provider || m.api !== route.api ||
						m.model !== route.model || !(signedGoogleStep(m, sourceProtocol(m.api, config.protocolTemplates)) ||
						(snapshot.selective && signedGptStep(m, sourceProtocol(m.api, config.protocolTemplates)))))
						rejected.push({ label, reason: "requires a signed Gemini 3/4 call or GPT Selective replay on the current route" });
					else candidates.push({ label, target: { kind: "reasoning", entryId, ...(snapshot.selective ? { selective: true } : {}) } });
				} else candidates.push({ label, target: { kind: "message", entryId } });
				continue;
			}
			const label = `Compaction:${target.blockId}`;
			if (
				snapshot.state.blocks.has(target.blockId) &&
				!changing.has(target.blockId) &&
				!snapshot.state.retiredBlockIds.has(target.blockId)
			)
				candidates.push({
					label,
					target: { kind: "block", blockId: target.blockId },
				});
			else rejected.push({ label, reason: "unknown compaction block" });
		}

		const receipt = planMarks(candidates, rejected, snapshot);
		const { accepted } = receipt;
		if (accepted.length > 0) {
			const record: ReduceRecord = {
				type: "reduce",
				id: newRecordId(),
				timestamp: this.now(),
				atHostEntryId: snapshot.leafId,
				op: "queue",
				targets: accepted.map((entry) => entry.target),
				...(reason?.trim() ? { reason } : {}),
				source,
			};
			this.write(snapshot, [record]);
		}

		return receipt;
	}

	// ------------------------------------------------------------- compression

	/**
	 * Runs an immutable set of async compression windows. Each window is retried
	 * with the configured model chain before moving on; failed windows keep their
	 * original messages and boundaries for a later hook retry.
	 */
	async startCompression(
		view: HostView,
		trigger: CompressionTrigger,
		snapshot?: Snapshot,
	): Promise<void> {
		if (this.shutDown) return;
		let storePath: string | undefined;
		try {
			const config = this.config(view);
			if (!config.enabled || !config.autoCompress) return;

			const current = snapshot ?? this.snapshot(view, config);
			storePath = current.path;
			if (this.inFlight.has(current.path)) return;

			const stepOf = (entryId: string): number =>
				current.stepByEntry.get(entryId) ?? current.currentStep;
			const windowEntries: WindowEntry[] = current.visible.map((entry) => ({
				entryId: entry.entryId,
				ordinal: entry.ordinal,
				messages: entry.messages,
				startsStep: entry.startsStep,
			}));
			let plans = this.pendingCompressionPlans.get(current.path);
			if (plans && !this.isCompressionPlanUsable(plans, current)) {
				this.pendingCompressionPlans.delete(current.path);
				this.attempts.delete(current.path);
				plans = undefined;
			}
			if (!plans) {
				const restored = this.restoreCompressionPlans(current, windowEntries, config);
				plans =
					restored && this.isCompressionPlanUsable(restored, current)
						? restored
						: undefined;
			}
			if (!plans) {
				const windows = selectCompressionWindows({
					entries: windowEntries,
					coveredIds: coveredEntryIds(
						projectionBlocks([...current.state.blocks.values()]),
					),
					protectedIds: current.protectedIds,
					boundaryIds: current.boundaryIds,
					tokensByEntry: current.tokensByEntry,
					minTokens: config.compressionWindowTokens,
					maxTokens: config.compressionMaxWindowTokens,
				});
				plans = windows.map((window) => {
					const steps = window.entryIds.map(stepOf);
					const context = this.previousContext(
						windowEntries,
						window,
						config,
						stepOf,
					);
					return {
						window,
						stepRange: { from: steps[0], to: steps[steps.length - 1] },
						context,
						windowFingerprint: messageFingerprint(windowMessages(window)),
						contextFingerprint: context
							? messageFingerprint(context.messages)
							: undefined,
					};
				});
			}
			if (plans.length === 0) return;

			const signature = plans
				.map((plan) => plan.window.entryIds.join(","))
				.join(";");
			const gate = this.windowGate(current.path, signature);
			if (!gate.run) {
				this.notifyThrottled(
					view,
					`compression paused for this session: ${gate.count} failed batch attempt(s), next try in ${formatDuration(gate.waitMs)}`,
					"warning",
				);
				return;
			}

			this.inFlight.add(current.path);
			const models = [trigger, ...(trigger.fallbacks ?? [])];
			const attemptsPerModel = Math.max(
				1,
				Math.floor(trigger.attemptsPerModel ?? config.compressionAttemptsPerModel),
			);
			const failedPlans: FixedWindowPlan[] = [];

			for (const plan of plans) {
				const { window, stepRange, context } = plan;
				let accepted = false;
				let superseded = false;
				let finalOutcome: CompressionOutcome | undefined;

				for (const candidate of models) {
					for (let attempt = 0; attempt < attemptsPerModel; attempt += 1) {
						if (this.shutDown) return;
						const outcome = await compressWindow({
							window,
							summarizer: candidate.summarize,
							instructions: config.compressionInstructions,
							blockId: this.nextBlockId(current),
							stepRange,
							maxTokens: config.compressionMaxOutputTokens || undefined,
							context,
							atHostEntryId: current.leafId,
							model: candidate.model,
							now: () => this.now(),
							signal: AbortSignal.timeout(COMPRESSION_TIMEOUT_MS),
						});
						if (this.shutDown && this.journal) return;
						finalOutcome = outcome;
						const usable =
							outcome.status !== "ok" ||
							this.sourcesStillUsable(view, outcome.block);
						const stored = this.finishCompression(view, current, window, outcome, {
							keepInFlight: true,
							notifyFailure: false,
						});
						if (outcome.status === "ok") {
							accepted = stored && usable;
							superseded = stored && !usable;
							break;
						}
					}
					if (accepted || superseded) break;
				}

				if (!accepted && !superseded) {
					failedPlans.push(plan);
					const span = `steps ${stepRange.from}-${stepRange.to}`;
					let detail = "no compression model is available";
					if (finalOutcome?.status === "rejected")
						detail = finalOutcome.reason;
					else if (finalOutcome?.status === "failed")
						detail = finalOutcome.error;
					this.notifyThrottled(
						view,
						`compression failed (${span}) after retry/fallback chain: ${detail}`,
						"error",
					);
				}
			}

			if (failedPlans.length > 0) {
				this.pendingCompressionPlans.set(current.path, failedPlans);
			} else {
				this.pendingCompressionPlans.delete(current.path);
				this.attempts.delete(current.path);
			}
			this.inFlight.delete(current.path);
		} catch (error) {
			if (storePath) this.inFlight.delete(storePath);
			this.notifyThrottled(
				view,
				`compression crashed: ${describeError(error)}`,
				"error",
			);
		}
	}

	/** Whether a cached plan still describes the current canonical projection. */
	private isCompressionPlanUsable(
		plans: readonly FixedWindowPlan[],
		snapshot: Snapshot,
	): boolean {
		const visibleById = new Map(
			snapshot.visible.map((entry, index) => [entry.entryId, { entry, index }]),
		);
		return plans.every(({ window, context, windowFingerprint, contextFingerprint }) => {
			const resolved = window.entries.map((entry) => visibleById.get(entry.entryId));
			if (resolved.some((item) => item === undefined)) return false;
			const located = resolved as { entry: (typeof window.entries)[number]; index: number }[];
			if (
				located.some(
					(item, index) =>
						index > 0 && item.index !== located[index - 1].index + 1,
				)
			)
				return false;
			const currentWindowMessages = located.flatMap(({ entry }) => entry.messages);
			if (
				windowFingerprint &&
				messageFingerprint(currentWindowMessages) !== windowFingerprint
			)
				return false;
			const windowMatches = located.every(({ entry: current }, index) => {
				const expected = window.entries[index];
				return (
					current.messages.length === expected.messages.length &&
					current.messages.every((message, messageIndex) =>
						sameMessage(message, expected.messages[messageIndex]),
					)
				);
			});
			if (!windowMatches) return false;
			if (!context?.entryIds) return true;
			const contextResolved = context.entryIds.map((entryId) =>
				visibleById.get(entryId),
			);
			if (contextResolved.some((item) => item === undefined)) return false;
			const contextLocated = contextResolved as {
				entry: (typeof window.entries)[number];
				index: number;
			}[];
			if (
				contextLocated.some(
					(item, index) =>
						index > 0 &&
						item.index !== contextLocated[index - 1].index + 1,
				)
			)
				return false;
			const currentContextMessages = contextLocated.flatMap(
				({ entry }) => entry.messages,
			);
			if (
				contextFingerprint &&
				messageFingerprint(currentContextMessages) !== contextFingerprint
			)
				return false;
			return (
				currentContextMessages.length === context.messages.length &&
				currentContextMessages.every((message, index) =>
					sameMessage(message, context.messages[index]),
				)
			);
		});
	}

	/**
	 * Read-only context for one window: the last `compressionContextSteps` steps
	 * before it, which stored blocks already cover. Sending them lets a summary
	 * keep continuity without the compressor re-summarizing material it already
	 * replaced (docs/ctx-runtime-model.md §4).
	 */
	private previousContext(
		entries: readonly WindowEntry[],
		window: CompressionWindow,
		config: DynamiteConfig,
		stepOf: (entryId: string) => number,
	): SummaryContext | undefined {
		if (config.compressionContextSteps <= 0) return undefined;
		const index = entries.findIndex(
			(entry) => entry.entryId === window.entryIds[0],
		);
		if (index <= 0) return undefined;
		const selection = contextStepsBefore(
			entries,
			index,
			config.compressionContextSteps,
		);
		if (!selection) return undefined;
		const messages = selection.entries.flatMap((entry) => entry.messages);
		if (messages.length === 0) return undefined;
		const first = selection.entries[0].entryId;
		const last = selection.entries[selection.entries.length - 1].entryId;
		return {
			messages,
			stepRange: { from: stepOf(first), to: stepOf(last) },
			entryIds: selection.entries.map((entry) => entry.entryId),
		};
	}

	/**
	 * Retry gate for one session (store path), not for one window shape: a growing
	 * prefix would otherwise buy a fresh budget on every turn. Three attempts, then
	 * one retry per cooldown until a run succeeds (success clears the gate). Growth
	 * of the free region is not recovery — only a landed block is, and that cannot
	 * happen while the runs keep failing, so recovery has to be time-based.
	 */
	private windowGate(
		storePath: string,
		signature: string,
	): { run: boolean; count: number; waitMs: number } {
		const now = this.nowMs();
		const gate = this.attempts.get(storePath);
		if (gate && now < gate.retryAfterMs) {
			return { run: false, count: gate.count, waitMs: gate.retryAfterMs - now };
		}
		const count = gate ? gate.count + 1 : 1;
		this.attempts.set(storePath, {
			signature,
			count,
			retryAfterMs:
				count >= MAX_WINDOW_ATTEMPTS ? now + WINDOW_RETRY_COOLDOWN_MS : 0,
		});
		return { run: true, count, waitMs: 0 };
	}

	/** Wall clock; the host clock is used when it parses, so tests can move it. */
	private nowMs(): number {
		const parsed = Date.parse(this.now());
		return Number.isFinite(parsed) ? parsed : Date.now();
	}

	/**
	 * Next free block id, taken from every record in the store file (not only the
	 * ones on the current leaf): a rewind must never let a new block reuse an id
	 * that an off-path record already used.
	 */
	private nextBlockId(snapshot: Snapshot): number {
		let highest = 0;
		for (const record of this.journal?.records ?? readRecords(snapshot.path)) {
			if (record.type !== "block") continue;
			if (record.blockId > highest) highest = record.blockId;
		}
		return highest + 1;
	}

	// -------------------------------------------------------------------- flush

	/**
	 * `/ctx-flush`: one standard trigger, applied immediately instead of waiting for
	 * a pressure trigger or compatible rewrite. It also applies a queued reduce on its
	 * own; it only refuses when there is nothing at all to apply.
	 */
	flush(view: HostView, expected?: string): FlushResult {
		const config = this.config(view);
		// Acquire the writer and validate any legacy import before rebinding approval.
		this.storage(view.session());
		const inspected = this.inspect(view, config);
		if (expected !== undefined && inspected.status.changes.key !== expected)
			return { ok: false, message: "Session or queue changed. Review Changes before applying." };
		const { snapshot, meter, status, ready, survey } = inspected;
		const applicable = survey.items.filter((item) => item.countable).length;
		const pairCount = status.changes.pairs;
		if (ready.length === 0 && applicable === 0 && !pairCount) {
			return {
				ok: false,
				message:
					"nothing to flush: no completed compaction candidate and no countable reduce item (queue and store unchanged)",
			};
		}
		const writeCount = status.changes.writes.filter(w => w.ready).length;
		const ceiling = config.tokenProfiles?.find(p => meter.sizing.route && routeKey(p) === routeKey(meter.sizing.route))?.hardInputTokens;
		if (writeCount && status.changes.preview !== undefined &&
			status.changes.preview > Math.min(ceiling ?? Infinity, meter.contextWindow ?? Infinity))
			return { ok:false, message:"Projected context exceeds capacity. Shorten or withdraw pending Writes in Changes." };
		const committed = this.commitTrigger(view, snapshot, "flush", survey,
			{ before: meter.tokens, projected: status.changes.preview, policy: policyRange(config, meter.contextWindow) });
		if (!committed.changed) return { ok: false, message: "nothing to apply" };
		const parts: string[] = [];
		if (writeCount) parts.push("appended " + writeCount + " Agent note(s)");
		if (pairCount) parts.push(`applied ${pairCount} Tool Pair edit(s)`);
		if (ready.length > 0)
			parts.push(
				`committed ${ready.map((block) => `Compaction:${block.blockId}`).join(", ")}`,
			);
		if (committed.reducedTargets.length > 0)
			parts.push(`applied ${committed.reducedTargets.length} reduce item(s)`);
		return { ok: true, message: parts.join("; ") };
	}

	// ------------------------------------------------------------------- status

	/** `/ctx-info` body. */
	info(view: HostView): string {
		const config = this.config(view);
		const { snapshot, committed, ready, survey, meter: m, status, journal, skippedReasoning } = this.inspect(view, config);
		const usage = totalUsage(snapshot.state.runs);
		const lines: string[] = [];

		lines.push(`session ${snapshot.identity.sessionId}`);
		lines.push("Pi: use one context manager. Later extensions can change a checked request. Prefer Pakka for stronger host controls.");
		lines.push(`store ${journal?.path ?? snapshot.path}`);
		if (config.enabled && skippedReasoning?.length)
			lines.push("replay: skipped empty truncated reasoning " + skippedReasoning.map(n => "#" + n).join(", ") +
				" · original kept in Session");
		lines.push("cleanup trigger: " + workingTargetLabel(config.threshold));
		const range = policyRange(config, m.contextWindow);
		if (range) {
			const format = (n: number) => n.toLocaleString("en-US");
			lines.push("cleanup goal: " + (config.cleanupGoalPercent ? config.cleanupGoalPercent + "%" : "Auto") +
				" · ~" + format(range.goal) + " · room for new work " + format(range.headroom));
			const review = cleanupReview(range, status.occupancy?.tokens, m.tokens - (status.changes.preview ?? m.tokens));
			if (review && review.phase !== "normal") lines.push("cleanup review: " + review.phase +
				" · net ready " + format(review.ready) + " · remaining ~" + format(review.remaining));
		}
		if (status.output) lines.push(budgetReport(status.output)!);
		if (status.remaining) {
			const { parts, tokens, adjustment } = status.remaining;
			lines.push("remaining after ready ~" + tokens + " · " +
				Object.entries(parts).map(([name, n]) => name + " ~" + n).join(" · ") +
				" · fixed ~" + m.fixed + " · calibration " + adjustment);
			const { toolTokens, toolBasis } = status.meter;
			if (toolTokens !== undefined) lines.push("tool declarations within fixed ~" + toolTokens +
				" (" + toolBasis + ") · system and other overhead ~" + (m.fixed - toolTokens));
			for (const phase of status.phases)
				lines.push("phase review " + phase.tags + ": ~" + phase.tokens + " material before summary · " +
					phase.summaries + " summaries · inspect completion before ctx_compress");
		}
		const landing = status.changes.landing;
		if (landing) lines.push("last cleanup: trigger " + landing.trigger.toLocaleString("en-US") +
			" · goal " + landing.goal.toLocaleString("en-US") + " · projected ~" + landing.before + " → ~" + landing.projected);
		if (view.feedbackModel) {
			lines.push("protocol: " + protocolLabel(view.feedbackModel.api, config.protocolTemplates));
			lines.push("tokenizer: " + m.sizing.profile.status);
			const ledger = m.ledger();
			if (ledger.matched) {
				lines.push(`branch usage: ${ledger.samples}/${ledger.matched} matched replies with complete raw counters (current metering scope)`);
				if (ledger.samples) lines.push(`mean input ${Math.round(ledger.prompt / ledger.samples)} · total fresh ${ledger.fresh}` +
					` · cache read ${ledger.cacheRead} · cache write ${ledger.cacheWrite} · output ${ledger.output}`);
				if (ledger.applications) lines.push(`in-request cleanup: ${ledger.applications} sampled replies` +
					` · mean input ${Math.round(ledger.landingPrompt / ledger.applications)} · total fresh ${ledger.landingFresh}`);
				const comparisons = ledger.changedInputs + ledger.unchangedInputs;
				if (comparisons) lines.push("Responses input at Pi hook: previous input unchanged " +
					ledger.unchangedInputs + "/" + comparisons + " times · latest comparison " + (m.inputComparison ?? "unavailable"));
				if (ledger.bound) lines.push(`replay across requests: ${ledger.removed}/${ledger.bound} matched items reported removed (known denominators)`);
			}
			const band = m.radius === undefined ? "" : " · recent error band ±" + m.radius;
			lines.push(`adaptive occupancy: ~${m.tokens} · ${m.state}${band}`);
			if (m.imageBudget)
				lines.push(`new image estimate: ~${m.imageBudget.tier} tokens each${m.imageBudget.clip ? " · tile limited" : ""} · small images ~258`);
			if (m.signedTokens || m.foreignSteps) lines.push("reasoning: ~" + m.signedTokens +
				" signed tokens counted · " + m.foreignSteps + " foreign steps excluded");
			if (m.retention?.bound !== undefined) lines.push("GPT reasoning: " + m.retention.bound +
				" matched in prepared input · " + (m.retention.bound - m.retention.removed) + " without removal reports (retention unconfirmed)");
			if (m.retention) lines.push("GPT replay: " + (m.sizing.replay ?? "default") +
				" · last request reported removed " + m.retention.removed + " items (" + m.retention.prefix +
				" prefix mismatch, " + m.retention.tail + " in protected tail) · " + m.retention.excluded.length +
				" whole steps · " + m.retention.partial + " partial");
			if (m.retention?.removed) lines.push("removals: " +
				Object.entries(m.retention.reasons).map(([why, n]) => why + ": " + n).join(" · "));
			if (m.lastReview) lines.push("last prefix review: " + (m.lastReview.held ? "batched" : "eligible") +
				" · protected reasoning at risk ~" + m.lastReview.exposed + " · ready savings ~" + m.lastReview.net);
			if (m.possibleReasoningDrop)
				lines.push(`possible prior-turn reasoning drop: ~${m.possibleReasoningDrop} · excluded from calibration`);
			if (m.reported !== undefined) {
				const scale = m.gain === 1 ? "" : " · gain " + Number(m.gain.toFixed(4)) + "×";
				const result = m.accepted === undefined ? "excluded" : "accepted " + m.accepted + scale;
				lines.push(`last input sample: reported ${m.reported} · ${result}`);
			}
			for (const row of status.materials.slice(0, 8)) {
				lines.push(`review #${row.tag} · ${row.tools}: args ~${row.arguments}, reasoning ~${row.reasoning}` +
					(row.commentary ? ", includes assistant text" : "") +
					`; results ${row.omitted} omitted, ${row.queued} queued; remaining #${row.remaining.join(",#")}`);
			}
			const parts = status.meter.components;
			lines.push(`materials: arguments ~${parts.arguments} · signed reasoning ~${parts.reasoning} (${status.meter.protectedReasoning} protected) · results ~${parts.results} · other ~${parts.other}`);
			lines.push(`local projection: ${m.material} · system/tools ~${m.fixed} · Pi estimate (diagnostic only) ${view.usage()?.tokens ?? "n/a"}`);
		}
		if (journal) {
			const state = snapshot.state;
			if (view.feedbackModel) lines.push(...capacityReport(
				journal.records, ancestorIds(snapshot.byId, snapshot.leafId), routeKey(view.feedbackModel), view.endpoint, m.sizing.route,
			));
			lines.push(
				`projection: ${state.managed ? "managed" : "awaiting first confirmed response"} · ${state.prefix.size} stable results · ${state.cut?.ids.length ?? 0} entries cut (ctx_search / ctx_expand)`,
			);
		}
		lines.push(
			`turns: current ${snapshot.currentTurn} · steps: current ${snapshot.currentStep} · compressed through step ${snapshot.state.cursor?.compressedThroughStep ?? 0} · candidates cover through step ${this.candidateThroughStep(snapshot, ready)} · compression ${this.inFlight.has(snapshot.path) ? "in flight" : "idle"}`,
		);
		const committedLabel =
			committed.length > 0
				? ` (${committed.map((block) => block.blockId).join(",")})`
				: "";
		lines.push(
			`blocks: committed ${committed.length}${committedLabel} · candidates ${ready.length} · queue ${snapshot.state.pending.length} item(s) ≈${survey.queuedTokens}/${config.queueThresholdTokens} tok`,
		);
		lines.push(
			`protected tail: last ${config.protectedTail.steps} steps || ${config.protectedTail.tokens} tokens · ${snapshot.protectedIds.size} entr(ies)`,
		);
		lines.push(
			`raw accounting (diagnostic): prompt ${snapshot.accounting.lastPromptTokens ?? 0} tok · new work ${snapshot.accounting.newWorkTokens} tok · phase resets ${snapshot.accounting.phaseResets} · measured ${snapshot.accounting.measuredEntries}/estimated ${snapshot.accounting.estimatedEntries} entr(ies)`,
		);
		lines.push("reduce: " + status.queue.ready + " ready" +
			Object.entries(status.queue.waiting).map(([reason, n]) => " · " + n + " " + reason).join("") +
			" · ready pairs " + status.changes.pairs +
			(status.changes.preview === undefined ? "" : " · estimated after applying ~" + status.changes.preview));
		if (status.changes.writes.length) lines.push("pending Writes: " + status.changes.writes.length +
			" · ~" + status.changes.writes.reduce((n,w) => n + w.tokens,0) + " tokens · /dynamite → Changes to inspect or withdraw");
		if (status.changes.exposed) lines.push("ready prefix: " + (status.changes.hold ? "batching" : "no hold") +
			" · protected reasoning at risk ~" + status.changes.exposed);
		const lastTrigger = snapshot.state.cursor?.lastTrigger;
		if (lastTrigger) {
			lines.push(
				`last trigger: ${lastTrigger.policyReason ?? lastTrigger.cause} · blocks ${lastTrigger.appliedBlockIds.length} · tokensBefore ${lastTrigger.tokensBefore}`,
			);
		}
		lines.push(`models: ${formatTimeline(snapshot.state.runs)}`);
		const failure = lastFailure(snapshot.state.runs);
		if (failure) lines.push(`last failure: ${failure}`);
		lines.push(
			`ledger: ${snapshot.state.runs.length} run(s) · input ${usage.input} · output ${usage.output} · cacheRead ${usage.cacheRead} · cacheWrite ${usage.cacheWrite}`,
		);
		return lines.join("\n");
	}

	outputReport(view: HostView) {
		const records = this.inspectionJournal(view.session())?.records;
		if (!records?.length) return;
		const feedbackModel = view.feedbackModel && bindProtocol(view.feedbackModel, this.config(view).protocolTemplates);
		return budgetReport(outputBudget(records, new Map(view.fileEntries().map(e => [e.id, e])), view.leafId(), { ...view, feedbackModel }));
	}

	status(view: HostView, config = this.config(view)): DynamiteStatus {
		// Detach nested evidence (notably the previous prefix review) from the live journal.
		return structuredClone(this.inspect(view, config).status);
	}

	private forecast(snapshot: Snapshot, view: HostView, config: DynamiteConfig, records?: StoreRecord[], forecast = false) {
		const switched = !!modelTransition(snapshot.state.lastAdmission, view.feedbackModel)?.switched;
		const { legacy } = this.legacyDisplay(snapshot, switched);
		const messages = snapshot.alignmentEntries.flatMap(e => e.messages);
		const first = this.projectOnce(snapshot, messages, legacy);
		const ready = this.readyProjection(snapshot, messages, legacy, first, forecast);
		return { ...ready, first, switched, meter: this.measure(snapshot, view, config, first, records) };
	}

	private inspect(view: HostView, config: DynamiteConfig) {
		const journal = this.inspectionJournal(view.session());
		const snapshot = this.snapshot(view, config, undefined, journal);
		const { first, switched, survey, blocks:ready, targets, pairs, pairIds, after, meter } =
			this.forecast(snapshot, view, config, journal?.records);
		const committed = committedBlocks(snapshot);
		const { signedTokens, foreignSteps, reported, accepted, gain, lastReview, imageBudget,
			possibleReasoningDrop, material, fixed, retention, tokens, contextWindow, state, radius } = meter;
		const waiting = waitingReasons(survey.items);
		const trigger = snapshot.state.cursor?.lastTrigger;
		const protectedPairs = "receipt" in pairs ? snapshot.state.pairRecords.reduce((count, record) =>
			count + (pairs.receipt(record.id)?.edits.filter(e => e.state === "queued" && e.reason === "protected").length ?? 0), 0) : 0;
		const writesReady = after !== first && !!applyWrites(snapshot);
		const evidence = newerEvidence(snapshot);
		const source = config.enabled && first.aligned ? this.source(snapshot, config) : undefined;
		const changes: DynamiteStatus["changes"] = {
			writes: [...snapshot.state.notes.queued.values()].map(d => ({
				id: d.note, version: d.id, revision: d.revision, ready: writesReady, tokens: meter.weight(agentNote({ ...d, newer: evidence.get(d.atHostEntryId) })),
			})),
			readyReasoning: targets.filter(t => t.kind === "reasoning").length,
			appliedReasoning: snapshot.state.applied.filter(t => t.kind === "reasoning").length,
			landing: trigger?.landing,
			blocks: ready.length, pairs: pairIds.length, protectedPairs, last: trigger?.policyReason ?? trigger?.cause,
		};
		if (config.enabled && first.aligned && after.aligned && after !== first) {
			meter.bind(after);
			changes.preview = meter.projectedTokens(after);
			const { review } = this.prefixPolicy(meter, after, config, switched, this.cutAuthorized(snapshot));
			changes.exposed = review?.exposed;
			changes.hold = review?.held;
			// Approval binds the projection rather than just a count of queued items.
			changes.key = digest([source, meter.sizing.scope, view.feedbackScope,
				journal?.version, contextWindow, targets, pairIds, ready.map(b => b.blockId), changes,
				// Sources above bind original timestamps. Summary carriers may synthesize a fresh clock.
				after.messages.map(({ timestamp: _time, ...message }) => message)]);
		}
		const { runs } = snapshot.state;
		const last = runs.at(-1);
		const materials = config.enabled && first.aligned
			? materialRows(snapshot, materialEvidence(snapshot, first, meter, view),
				new Set([...pairs.occupied, ...activeReplacements(snapshot)]),
				digest([source, meter.sizing.scope, view.feedbackScope,
					journal?.version, snapshot.state.pending, snapshot.state.applied]))
			: [];
		const stock = config.enabled && first.aligned && after.aligned
			? inventory(snapshot, after, meter, changes.preview ?? tokens) : undefined;
		const loadout = !meter.wireFixed && view.toolDeclarations && view.feedbackScope !== undefined
			? Math.min(fixed, meter.sizing.count(JSON.stringify(view.toolDeclarations))) : undefined;
		const status: DynamiteStatus = {
			materials,
			remaining: stock?.remaining,
			output: journal && outputBudget(journal.records, snapshot.byId, snapshot.leafId, { ...view, feedbackModel: meter.sizing.route }),
			phases: stock && view.canCompress && view.canReduce !== false && config.reviewTools !== false && !this.inFlight.has(snapshot.path)
				? phases(snapshot, stock, cleanupReview(policyRange(config, contextWindow), tokens, tokens - stock.remaining.tokens)) : [],
			meter: {
				...meter.composition(), toolTokens: meter.toolTokens ?? loadout,
				toolBasis: meter.toolTokens !== undefined ? "wire" : loadout !== undefined ? "loadout" : undefined,
				text: meter.sizing.profile.issue === "asset missing" ? "Estimate · /ctx-tokenizer" : meter.sizing.profile.status,
				signedTokens, foreignSteps, reported, accepted, gain, lastReview, imageBudget, possibleReasoningDrop, material, fixed,
				removed: retention && { items: retention.removed, partial: retention.partial, tail: retention.tail, bound: retention.bound },
			},
			changes,
			blocks: { count: committed.length, throughStep: snapshot.state.cursor?.compressedThroughStep ?? 0 },
			queue: { count: survey.items.length, tokens: survey.queuedTokens, ready: targets.length, waiting },
			compression: this.inFlight.has(snapshot.path) ? "in flight" : "idle",
			lastFailure: !!lastFailure(runs),
		};
		if (config.enabled && first.aligned && tokens > 0) {
			const window = contextWindow && contextWindow > 0 ? contextWindow : undefined;
			status.occupancy = { tokens, percent: window ? tokens * 100 / window : undefined, contextWindow: window, state, radius };
		}
		if (last) status.lastRun = {
			outcome: last.outcome, stepRange: `${last.stepRange.from}-${last.stepRange.to}`,
			input: last.usage.input, output: last.usage.output,
		};
		return { snapshot, committed, ready, survey, meter, status, journal, after, skippedReasoning: first.skippedReasoning };
	}

	/** Highest step a ready candidate would cover (0 when none). */
	private candidateThroughStep(
		snapshot: Snapshot,
		blocks: readonly BlockRecord[],
	): number {
		let through = 0;
		for (const block of blocks) {
			for (const entryId of block.originalBlockIds) {
				const step = snapshot.stepByEntry.get(entryId);
				if (step !== undefined && step > through) through = step;
			}
		}
		return through;
	}

	/**
	 * Store-only report for any session id, including sessions from another cwd.
	 * The live session view (turns, protected tail, ordinals) is not available
	 * for a foreign session, so this stays with what the store itself knows — and
	 * says so, because it folds every branch, not just one leaf.
	 */
	storeReport(sessionId: string): string {
		const sql = journalPath(this.agentDir, sessionId);
		if (existsSync(sql)) return describeStore(sql);
		const files = findStoreFiles(this.base.agentDir, sessionId);
		if (files.length === 0) {
			return `no dynamite store for session ${sessionId} under ${dynamiteSessionsRoot(this.base.agentDir)}`;
		}
		return files.map((file) => describeStore(file)).join("\n\n");
	}

	// ---------------------------------------------------------------- internals

	config(view: HostView): DynamiteConfig {
		const { config, warnings } = readConfig(this.base.agentDir);
		for (const warning of warnings)
			this.notifyThrottled(view, `config: ${warning}`, "warning");
		return config;
	}

	private now(): string {
		return this.base.now ? this.base.now() : new Date().toISOString();
	}

	private notifyThrottled(
		view: HostView,
		message: string,
		level: NotifyLevel,
	): void {
		const last = this.notifications.get(message);
		const current = Date.now();
		if (last !== undefined && current - last < NOTIFY_THROTTLE_MS) return;
		this.notifications.set(message, current);
		if (this.shutDown) return;
		// Never let a notification escape into the caller: this runs on async
		// completion paths whose rejections are unhandled and end the process.
		try {
			view.notify(message, level);
		} catch {
			// host context already gone; the store keeps the durable record
		}
	}

	private snapshot(view: HostView, config: DynamiteConfig, staged?: StoreRecord[],
		preview?: Pick<SessionJournal, "records">): Snapshot {
		const session = view.session();
		const journal = preview ?? this.storage(session);
		this.sizing = sizingFor(config, view, this.agentDir, this.sizing);
		this.sizing.count.beginPass();
		const contextEntries = view.contextEntries();
		const snapshot = buildSnapshot({
			weight: retentionWeight(this.sizing, journal?.records ?? [], contextEntries, view.feedbackScope),
			records: staged?.length ? journal?.records.concat(staged) : journal?.records,
			agentDir: this.base.agentDir,
			session,
			leafId: view.leafId(),
			fileEntries: view.fileEntries(),
			contextEntries,
			toMessages: view.toMessages,
			toContextMessages: view.toContextMessages,
			protectedTail: config.protectedTail,
		});
		const route = view.feedbackModel;
		snapshot.protocolTemplates = config.protocolTemplates;
		const api = route && protocol(bindProtocol(route, config.protocolTemplates));
		if (route && api === anthropic) {
			snapshot.signedProse = { route, delivered: snapshot.state.addresses, frozen: snapshot.state.prefix };
		}
		snapshot.userTail = api === anthropic || api === google;
		if (this.sizing.replay === "selective") snapshot.selective = view.feedbackModel;
		return snapshot;
	}

	private restoreCompressionPlans(
		snapshot: Snapshot,
		entries: readonly WindowEntry[],
		config: DynamiteConfig,
	): FixedWindowPlan[] | undefined {
		const byId = new Map(entries.map((entry, index) => [entry.entryId, { entry, index }]));
		const blockKeys = new Set(
			[...snapshot.state.blocks.values()].map((block) =>
				block.originalBlockIds.join("\u0000"),
			),
		);
		const latest = new Map<string, RunRecord>();
		for (const run of snapshot.state.runs) {
			if (run.windowEntryIds && run.windowEntryIds.length > 0)
				latest.set(run.windowEntryIds.join("\u0000"), run);
		}
		const candidates = [...latest.entries()]
			.filter(
				([key, run]) =>
					!blockKeys.has(key) &&
					(run.outcome === "failed" || run.outcome === "rejected") &&
					!!run.windowEntryIds,
			)
			.map(([, run]) => run)
			.sort((left, right) => {
				const leftIndex = byId.get(left.windowEntryIds?.[0] ?? "")?.index ?? Infinity;
				const rightIndex = byId.get(right.windowEntryIds?.[0] ?? "")?.index ?? Infinity;
				return leftIndex - rightIndex;
			});
		if (candidates.length === 0) return undefined;

		const plans: FixedWindowPlan[] = [];
		for (const run of candidates) {
			const ids = run.windowEntryIds;
			if (!ids || ids.length === 0) continue;
			const located = ids.map((id) => byId.get(id));
			if (located.some((item) => item === undefined)) continue;
			const resolved = located as { entry: WindowEntry; index: number }[];
			if (
				resolved.some(
					(item, index) =>
						index > 0 && item.index !== resolved[index - 1].index + 1,
				)
			)
				continue;
			const first = resolved[0];
			const last = resolved[resolved.length - 1];
			const anchor = entries[last.index + 1];
			if (!anchor) continue;
			const fromOrdinal = first.entry.ordinal;
			const toOrdinal = last.entry.ordinal;
			if (fromOrdinal === undefined || toOrdinal === undefined) continue;

			let context: SummaryContext | undefined;
			if (run.contextEntryIds && run.contextEntryIds.length > 0) {
				const contextLocated = run.contextEntryIds.map((id) => byId.get(id));
				if (contextLocated.some((item) => item === undefined)) continue;
				const contextEntries = contextLocated.map((item) => (item as { entry: WindowEntry }).entry);
				context = {
					messages: contextEntries.flatMap((entry) => entry.messages),
					stepRange: run.contextStepRange ?? {
						from: contextEntries[0].ordinal ?? 0,
						to: contextEntries[contextEntries.length - 1].ordinal ?? 0,
					},
					entryIds: [...run.contextEntryIds],
				};
			}

			const windowEntries = resolved.map((item) => item.entry);
			const tokens = windowEntries.reduce(
				(total, entry) => total + (snapshot.tokensByEntry.get(entry.entryId) ?? 0),
				0,
			);
			const restoredWindow: CompressionWindow = {
				entries: windowEntries,
				entryIds: [...ids],
				anchorEntryId: anchor.entryId,
				tokens,
				fromOrdinal,
				toOrdinal,
				oversized: tokens > config.compressionMaxWindowTokens,
			};
			plans.push({
				window: restoredWindow,
				stepRange: run.stepRange,
				context,
				windowFingerprint:
					run.windowFingerprint ??
					messageFingerprint(windowMessages(restoredWindow)),
				contextFingerprint:
					run.contextFingerprint ??
					(context ? messageFingerprint(context.messages) : undefined),
			});
		}
		return plans.length > 0 ? plans : undefined;
	}

	private projectOnce(
		snapshot: Snapshot,
		messages: MessageLike[],
		legacy: LegacyDisplay,
	): ProjectionOutcome {
		return project({
			...legacy,
			messages,
			visible: snapshot.visible,
			alignmentEntries: snapshot.alignmentEntries,
			originals: snapshot.byId,
			state: projectionState(snapshot),
			edited: pairProjection(snapshot).ranges,
			protectedIds: snapshot.protectedIds,
			boundaryIds: snapshot.boundaryIds,
		});
	}

	private write(snapshot: Snapshot, records: StoreRecord[]): void {
		if (this.journal) {
			this.journal.append(records);
			return;
		}
		const header = makeHeader(snapshot.identity, this.base.version, this.now());
		appendRecords(snapshot.path, records, { header });
	}

	/** Stores a finished run and reports it. Runs on the async completion path. */
	private finishCompression(
		view: HostView,
		snapshot: Snapshot,
		window: CompressionWindow,
		outcome: CompressionOutcome,
		options: { keepInFlight?: boolean; notifyFailure?: boolean } = {},
	): boolean {
		if (!options.keepInFlight) this.inFlight.delete(snapshot.path);
		const span = `steps ${outcome.run.stepRange.from}-${outcome.run.stepRange.to}`;

		if (
			outcome.status === "ok" &&
			!this.sourcesStillUsable(view, outcome.block)
		) {
			const superseded: RunRecord = {
				type: "run",
				id: outcome.run.id,
				timestamp: outcome.run.timestamp,
				atHostEntryId: null,
				stepRange: outcome.run.stepRange,
				model: outcome.run.model,
				usage: outcome.run.usage,
				outcome: "superseded",
			};
			if (!this.writeSafely(view, snapshot, [superseded])) return false;
			this.notifyThrottled(
				view,
				`compression superseded (${span}): its source entries left the current branch; tokens are still in the ledger`,
				"warning",
			);
			return true;
		}

		const records: StoreRecord[] =
			outcome.status === "ok" ? [outcome.run, outcome.block] : [outcome.run];
		if (!this.writeSafely(view, snapshot, records)) return false;

		if (outcome.status === "ok") {
			if (!options.keepInFlight) this.attempts.delete(snapshot.path);
			const size = window.oversized
				? `, ${window.tokens} tok > compressionMaxWindowTokens (single turn)`
				: "";
			this.notifyThrottled(
				view,
				`Compaction:${outcome.block.blockId} ready (${window.entryIds.length} entries, ${span}${size}); commits at the next trigger`,
				"info",
			);
			return true;
		}

		if (options.notifyFailure === false) return true;
		if (outcome.status === "rejected") {
			this.notifyThrottled(
				view,
				`compression rejected (${span}): ${outcome.reason}`,
				"warning",
			);
			return true;
		}
		this.notifyThrottled(
			view,
			`compression failed (${span}): ${outcome.error}`,
			"error",
		);
		return true;
	}

	private writeSafely(
		view: HostView,
		snapshot: Snapshot,
		records: StoreRecord[],
	): boolean {
		try {
			this.write(snapshot, records);
			return true;
		} catch (error) {
			this.notifyThrottled(
				view,
				`compression result could not be stored: ${describeError(error)}`,
				"error",
			);
			return false;
		}
	}

	/** True while a finished block is still usable and would pass commit readiness. */
	private sourcesStillUsable(view: HostView, block: BlockRecord): boolean {
		try {
			const current = this.snapshot(view, this.config(view));
			if (!block.originalBlockIds.every((id) => current.visibleIds.has(id)))
				return false;
			// Readiness must agree with the commit path: a window that split a native
			// call/result association is held as `incomplete-tool-pair` at commit
			// time, so it must not be announced as a ready candidate now.
			return blockReadiness(
				{
					blockId: block.blockId,
					originalBlockIds: block.originalBlockIds,
					text: block.text,
					verified: block.verified,
				},
				current.visibleIds,
				current.protectedIds,
				current.boundaryIds,
				current.visible,
			).ready;
		} catch {
			// A host read failure must not lose a finished block.
			return true;
		}
	}

	/** Commits a trigger: candidate blocks plus the reduce items it may apply. */
	private commitTrigger(
		view: HostView,
		snapshot: Snapshot,
		cause: TriggerCause,
		survey: ReturnType<typeof surveyFor>,
		estimate: { before: number; projected?: number; policy: ReturnType<typeof policyRange> },
		policyReason?: NonNullable<CursorRecord["lastTrigger"]>["policyReason"],
		stage?: StoreRecord[],
	): { changed: boolean; reducedTargets: QueueTarget[]; blockIds: number[] } {
		const ready = candidateBlocks(snapshot);
		const reduceTargets = selectTriggerTargets(survey.items);
		const appliedPairIds = pairProjection(snapshot).ready;
		if (ready.length === 0 && reduceTargets.length === 0 && !appliedPairIds.length) {
			return { changed: false, reducedTargets: [], blockIds: [] };
		}

		const records: StoreRecord[] = [];
		if (reduceTargets.length > 0) {
			const releasedTokens = survey.items.reduce(
				(sum, item) => (item.countable ? sum + item.tokens : sum),
				0,
			);
			records.push({
				type: "reduce",
				id: newRecordId(),
				timestamp: this.now(),
				atHostEntryId: snapshot.leafId,
				op: "apply",
				targets: reduceTargets,
				trigger: cause,
				releasedTokens,
			} satisfies ReduceRecord);
		}

		for (const write of applyWrites(snapshot) ?? []) records.push({ ...write, timestamp: this.now() });
		const config = this.config(view);
		const range = estimate.policy;
		records.push({
			type: "cursor",
			id: newRecordId(),
			timestamp: this.now(),
			atHostEntryId: snapshot.leafId,
			compressedThroughStep: this.compressedThroughStep(snapshot, ready),
			protectedTail: { ...config.protectedTail },
			lastTrigger: {
				cause,
				...(policyReason ? { policyReason } : {}),
				tokensBefore: estimate.before,
				...(range && estimate.projected !== undefined ? { landing: {
					trigger: range.trigger, goal: range.goal, before: estimate.before, projected: estimate.projected,
				} } : {}),
				appliedBlockIds: ready.map((block) => block.blockId),
				...(appliedPairIds.length ? { appliedPairIds } : {}),
			},
		});

		if (stage) stage.push(...records);
		else this.write(snapshot, records);
		return {
			changed: true,
			reducedTargets: reduceTargets,
			blockIds: ready.map((block) => block.blockId),
		};
	}

	/** Highest step index covered by the blocks this trigger commits. */
	private compressedThroughStep(
		snapshot: Snapshot,
		blocks: readonly BlockRecord[],
	): number {
		let through = snapshot.state.cursor?.compressedThroughStep ?? 0;
		for (const block of blocks) {
			for (const entryId of block.originalBlockIds) {
				const step = snapshot.stepByEntry.get(entryId);
				if (step !== undefined && step > through) through = step;
			}
		}
		return through;
	}
}

/** Coarse duration for operator-facing notices ("next attempt in 10m"). */
function formatDuration(ms: number): string {
	const seconds = Math.max(1, Math.round(ms / 1000));
	if (seconds < 90) return `${seconds}s`;
	return `${Math.round(seconds / 60)}m`;
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Reason recorded by one run that did not produce a block. */
function runFailureDetail(run: RunRecord): string | undefined {
	if (run.outcome === "failed") return run.error;
	if (run.outcome === "rejected") return run.reason;
	return undefined;
}

/** Reason recorded by the newest run that did not produce a block. */
function lastFailure(runs: readonly RunRecord[]): string | undefined {
	for (let index = runs.length - 1; index >= 0; index--) {
		const run = runs[index];
		const detail = runFailureDetail(run);
		if (detail)
			return `${detail} (steps ${run.stepRange.from}-${run.stepRange.to})`;
	}
	return undefined;
}

/** "t1-2 model · t3-3 other (1 not accepted)" — empty when nothing ran yet. */
function formatTimeline(runs: readonly RunRecord[]): string {
	const stretches = modelTimeline(runs).map(
		(stretch) =>
			`t${stretch.from}-${stretch.to} ${stretch.model}${stretch.failures > 0 ? ` (${stretch.failures} not accepted)` : ""}`,
	);
	return stretches.length > 0 ? stretches.join(" · ") : "none yet";
}

/** Store-only view, used for foreign sessions. */
function describeStore(path: string): string {
	const state = foldRecords(path.endsWith(".sqlite") ? inspectJournal(path) : readRecords(path), null);
	const committed = [...state.committedBlockIds].sort((a, b) => a - b);
	const uncommitted = [...state.blocks.keys()]
		.filter((id) => !state.committedBlockIds.has(id))
		.sort((a, b) => a - b);
	const usage = totalUsage(state.runs);
	const list = (ids: number[]) => (ids.length > 0 ? ` (${ids.join(",")})` : "");
	const lines: string[] = [];

	lines.push(`store ${path}`);
	lines.push("scope: every branch in this file (no live leaf view)");
	lines.push(
		`blocks: committed ${committed.length}${list(committed)} · uncommitted ${uncommitted.length}${list(uncommitted)}`,
	);
	lines.push(
		`queue ${state.pending.length} item(s) · applied ${state.applied.length}`,
	);
	lines.push(
		`compressed through step ${state.cursor?.compressedThroughStep ?? 0}${state.cursor?.lastTrigger ? ` · last trigger ${state.cursor.lastTrigger.policyReason ?? state.cursor.lastTrigger.cause}` : ""}`,
	);
	lines.push(`models: ${formatTimeline(state.runs)}`);
	const failure = lastFailure(state.runs);
	if (failure) lines.push(`last failure: ${failure}`);
	lines.push(
		`ledger: ${state.runs.length} run(s) · input ${usage.input} · output ${usage.output} · cacheRead ${usage.cacheRead} · cacheWrite ${usage.cacheWrite}`,
	);
	return lines.join("\n");
}
