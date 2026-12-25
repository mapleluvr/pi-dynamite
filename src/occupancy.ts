import { bindProtocol, protocol, wireScope, sourceProtocol } from "./protocol.ts";
import { counters, observe, predict, uncertainty, type Calibration } from "./calibration.ts";
import { billedPromptTokens } from "./accounting.ts";
import type { DynamiteConfig, TokenProfile } from "./config.ts";
import { bindRetention, encryptedStep, gptResponses, native, outputEvidence, releasedCost, signedOutput,
	type PrefixReview, type Retention } from "./reasoning.ts";
import { geminiMeter, modelIdentity } from "./tokenizer-families.ts";
import { geminiSignature } from "./gemini-wire.ts";
import { imageMeter, prepareGemini, type GeminiCheckpoint } from "./gemini-meter.ts";
import { assistantTail, type EntryLike, type MessageLike, tagVisibleText, toolHeader, visibleText } from "./entries.ts";
import { feedbackFor, routeKey, type FeedbackModel } from "./feedback.ts";
import { digest } from "./journal.ts";
import { argumentBody, cachedCounter, materialCounter, outputWitness } from "./material.ts";
import type { ProjectionOutcome } from "./projection.ts";
import type { HostView } from "./runtime.ts";
import type { Snapshot } from "./snapshot.ts";
import type { CleanupLanding, StoreRecord } from "./store.ts";
import { google, object, responses } from "./transcript.ts";
import { stableHints } from "./vendor/step-feedback.js";

export type MeterReceipt = {
	version: 1;
	scope: string;
	loadout: string;
	wire: string;
	reply: string;
	fixed: number;
	/** Subset of fixed, measured from tool arrays in the same payload. */
	toolTokens?: number;
	calibration: Calibration;
	gemini?: GeminiCheckpoint;
	/** Old offsets were learned with a different cost for signed history. */
	basis?: 2;
	replay?: TokenProfile["reasoningReplay"];
	retention?: Retention;
	/** Full Responses input at Pi's payload hook, before any transport delta. */
	inputPrefix?: InputPrefix;
	prefixReview?: PrefixReview;
	/** Shadow observation only. Cache reads are raw provider counters. */
	cleanup?: CleanupLanding & { applied: boolean; cacheRead?: number };
};

type InputPrefix = { items: number; hash: string; previous?: "unchanged" | "changed" };

// Compare ordered JSON including tool results and configuration updates.
// Omit the verdict if either observation is missing. This tells us nothing
// about transport rewrites or which items a provider retained internally.
function compareInput(payload: unknown, last?: InputPrefix): InputPrefix | undefined {
	if (!object(payload) || !Array.isArray(payload.input) || !payload.input.length) return;
	const rows = payload.input;
	const current: InputPrefix = { items: rows.length, hash: digest(rows) };
	if (last) {
		const prefix = last.items === rows.length ? current.hash
			: last.items < rows.length ? digest(rows.slice(0, last.items)) : undefined;
		current.previous = prefix === last.hash ? "unchanged" : "changed";
	}
	return current;
}

// Keep only the signature of the observed reply; the host writes its entry ID
// after message_end. Two children of one request anchor can be different replies.
export function signature(m: MessageLike) {
	return digest([m.provider, m.api, m.model, m.timestamp, m.stopReason, m.content, m.usage]);
}

export function sizingFor(config: DynamiteConfig, view: HostView, dir: string, previous?: Sizing) {
	const route = view.feedbackModel && bindProtocol(view.feedbackModel, config.protocolTemplates);
	const profile = feedbackFor(config, route, dir);
	const setting = config.tokenProfiles?.find((p) => route && routeKey(p) === routeKey(route));
	const image = setting?.imageReserveTokens;
	const replay = route && gptResponses(route) ? setting?.reasoningReplay : undefined;
	const gemini = geminiMeter(route);
	// A previously unrecognized alias or non-Responses GPT route priced
	// images at the reserve, even with a manually selected tokenizer.
	const identity = route && modelIdentity(route);
	const changedGrid = route && identity?.grid && (!responses(protocol(route)) || identity.source === "provider alias");
	const media = gemini ? "gemini-v1" : changedGrid ? ["grid-v1", image] : image;
	const scope = digest([route && routeKey(route), wireScope(view.endpoint, route), profile.status, media]);
	if (previous?.scope === scope && previous.replay === replay && previous.profile.countText === profile.countText) return previous;
	const count = cachedCounter(profile.countText);
	const weight = materialCounter(route, count, typeof image === "number" ? image : undefined);
	return { scope, weight, count, profile, route, gemini, replay };
}
type Sizing = {
	replay?: TokenProfile["reasoningReplay"];
	scope: string;
	gemini?: number;
	profile: ReturnType<typeof feedbackFor>;
	route?: FeedbackModel;
	count: ReturnType<typeof cachedCounter>;
	weight: ReturnType<typeof materialCounter>;
};

function overhead(payload: unknown, count: Sizing["count"]) {
	if (!object(payload)) return { hash: digest([]), tokens: 0, toolTokens: undefined };
	const keys = [
		"tools",
		"tool_choice",
		"instructions",
		"system",
		"systemInstruction",
		"response_format",
		"text",
		"output_config",
		"toolConfig",
	];
	const parts = keys.map((k) => payload[k]);
	const declarations = new Set([keys.indexOf("tools")]);
	if (object(payload.config)) {
		parts.push(payload.config.systemInstruction, payload.config.tools);
		declarations.add(parts.length - 1);
	}
	for (const messages of [payload.input, payload.messages]) {
		if (!Array.isArray(messages)) continue;
		for (const m of messages) {
			if (!object(m)) continue;
			if (m.role === "system" || m.role === "developer") parts.push(m.content);
			if (m.type === "additional_tools" || m.type === "tool_search_output") {
				declarations.add(parts.length);
				parts.push(m.tools);
			}
		}
	}
	let tokens = 0, toolTokens = 0;
	for (const [i, p] of parts.entries()) {
		if (p === undefined) continue;
		const size = count(typeof p === "string" ? p : JSON.stringify(p));
		tokens += size;
		if (declarations.has(i)) toolTokens += size;
	}
	return { hash: digest(parts), tokens, toolTokens };
}

function receiptLookup(records: readonly StoreRecord[], scope: string) {
	// Both the parent and the actual response must match. Two children of the
	// same request anchor can be entirely different continuations.
	const receipts = new Map<string, MeterReceipt>();
	for (const r of records) {
		if (r.type === "admission" && r.outcome === "sent" && r.meter?.version === 1 && r.meter.scope === scope)
			receipts.set(JSON.stringify([r.atHostEntryId, r.meter.reply]), r.meter);
	}
	return (m: MessageLike, parent?: string | null) =>
		m.role === "assistant" && receipts.size ? receipts.get(JSON.stringify([parent ?? null, signature(m)])) : undefined;
}

// One view of signed history for protection, queue weights and occupancy.
// Lookup individual outputs across route switches. Only the immediately
// preceding successful reply can describe the current input and removals.
function history(sizing: Sizing, records: readonly StoreRecord[], path: EntryLike[], loadout?: string) {
	const lookup = receiptLookup(records, sizing.scope);
	const bound = new Map<string, MeterReceipt>();
	const samples = new Map<string, Pick<Calibration, "output">>();
	const parents = new Map<string | null | undefined, EntryLike>();
	const completed = new Set<string>();
	let latest: MeterReceipt | undefined;
	let reported: number | undefined;
	const boundary = sizing.replay === "current_turn"
		? path.reduce((last, e, i) => e.message?.role === "user" ? i : last, -1) : -1;
	for (const [i, e] of path.entries()) {
		const m = e.message;
		if (m?.role !== "assistant" || m.stopReason === "error" || m.stopReason === "aborted") continue;
		parents.set(e.parentId, e);
		if (i < boundary) completed.add(e.id);
		const match = lookup(m, e.parentId);
		if (match) bound.set(e.id, match);
		latest = match?.replay === sizing.replay && (loadout === undefined || match?.loadout === loadout) ? match : undefined;
		reported = latest && billedPromptTokens(m.usage);
		if (match) samples.set(e.id, match.calibration);
		if (!match?.calibration.output && match?.basis !== 2 && sizing.route) {
			const output = signedOutput(m, sizing.route, sizing.count, !!match);
			if (output) samples.set(e.id, { output });
		}
	}
	const removed = new Set(latest?.retention?.excluded);
	const withheld = (id: string) => completed.has(id) || removed.has(id);
	const images = sizing.gemini ? imageMeter(latest?.gemini, bound.values()) : undefined;
	return { latest, bound, samples, parents, completed, removed, withheld, images, reported };
}

export function retentionWeight(sizing: Sizing, records: readonly StoreRecord[], path: EntryLike[] = [], loadout?: string) {
	const { samples, parents, withheld, images } = history(sizing, records, path, loadout === undefined ? undefined : digest(loadout));
	return (m: MessageLike, parent?: string | null) => {
		const e = m.role === "assistant" ? parents.get(parent) : undefined;
		const sample = e && samples.get(e.id);
		return releasedCost(m, e?.message, sample, sizing.route && native(m, sizing.route) ? protocol(sizing.route) : undefined) ??
			sizing.weight(m, sample, images?.price, !!e && withheld(e.id));
	};
}

export function occupancy(
	view: HostView,
	snapshot: Snapshot,
	sizing: Sizing,
	projection: ProjectionOutcome,
	records: readonly StoreRecord[],
	switched: boolean,
) {
	const loadout = view.feedbackScope === undefined ? undefined : digest(view.feedbackScope);
	const path = snapshot.visible.map(e => ({
		type: "message", id: e.entryId, parentId: snapshot.byId.get(e.entryId)?.parentId,
		message: e.messages.length === 1 ? e.messages[0] : undefined,
	}));
	const { latest, bound, samples: evidence, completed, removed, withheld, images, reported } =
		history(sizing, records, path, loadout);
	const prior = latest?.basis === 2 ? latest.calibration : undefined;
	const entries = snapshot.visible.map(e => {
		if (e.messages.length !== 1 || e.messages[0].role !== "assistant") return e;
		const match = bound.get(e.entryId);
		if (match?.basis === 2 && match.calibration.raw && match.wire === latest?.wire &&
			match.loadout === latest.loadout && match.replay === sizing.replay) return e;
		return { ...e, messages: [{ ...e.messages[0], usage: undefined }] };
	});
	const fixed = latest?.fixed ?? sizing.count(view.feedbackScope ?? "");
	const hints = switched
		? undefined
		: stableHints(snapshot.visible, new Map(), new Set(projection.omittedEntries), snapshot.state.prefix).hints;
	const samples = new WeakMap<MessageLike, Pick<Calibration, "output">>();
	const labels = new WeakMap<MessageLike, number>();
	const released = new WeakMap<MessageLike, number>();
	const owners = new WeakMap<MessageLike, string>();
	function bind(p: ProjectionOutcome) {
		p.messages.forEach((m, i) => {
			if (m.role !== "assistant" || !sizing.route || !native(m, sizing.route)) return;
			const id = p.owners[i]?.[0];
			if (!id) return;
			owners.set(m, id);
			const sample = evidence.get(id);
			if (!sample) return;
			const source = snapshot.byId.get(id)?.message;
			if (images && signature(m) !== (bound.get(id)?.reply ?? (source && signature(source)))) {
				const cost = releasedCost(m, source, sample, protocol(sizing.route));
				if (cost !== undefined) {
					released.set(m, cost);
					return;
				}
				const ordinal = snapshot.ordinals?.get(id);
				if (!source || ordinal === undefined || !geminiSignature(m, protocol(sizing.route)) ||
					signature(assistantTail(source, ordinal, protocol(sizing.route))) !== signature(m)) return;
				labels.set(m, sizing.count(visibleText(m)) - sizing.count(visibleText(source)));
			}
			samples.set(m, sample);
		});
	}
	bind(projection);
	const measure = (m: MessageLike, omit: boolean) =>
		released.get(m) ?? Math.max(0, sizing.weight(m, samples.get(m), images?.price, omit) + (labels.get(m) ?? 0));
	const weight = (m: MessageLike) => measure(m, withheld(owners.get(m) ?? ""));
	const bodyTokens = (messages: MessageLike[]) => messages.reduce((n, m) => n + weight(m), 0);
	// Include previously delivered labels in the effective prompt. Score a new
	// label only when it is actually emitted below, after the planner runs.
	function materialWeights(p: ProjectionOutcome) {
		const weights = p.messages.map(weight);
		for (const [id, slot] of p.toolSlots) {
			const hint = hints?.get(id);
			if (!hint) continue;
			const shown = tagVisibleText(slot.source, toolHeader(slot, hint));
			weights[slot.index] = weight(shown);
		}
		return weights;
	}
	const materialTokens = (p: ProjectionOutcome) => materialWeights(p).reduce((sum, n) => sum + n, 0);
	const material = materialTokens(projection);
	const tokens = predict(prior, material + fixed);
	const contextWindow = view.contextWindow ?? view.usage()?.contextWindow;
	const reasoning = (m: MessageLike) => Math.max(0, weight(m) - measure(m, true));
	// Attribute effective material for review and inspection. One signed output receipt
	// can price an entire step: reserve its measured reasoning first, then
	// attribute at most the remaining weight to arguments. Never add it twice.
	const signed = (m: MessageLike) => {
		const units = samples.get(m)?.output?.reasoning;
		return units && !withheld(owners.get(m) ?? "") && Array.isArray(m.content) &&
			(images ? geminiSignature(m, sizing.route && protocol(sizing.route)) : m.content.some(p => p.type === "thinking" && p.thinkingSignature)) ? units : 0;
	};
	function stepCost(m: MessageLike) {
		const total = weight(m);
		const reasoning = Math.min(total, signed(m));
		let body = 0;
		if (Array.isArray(m.content)) for (const part of m.content) {
			if (part.type === "toolCall") body += sizing.count(argumentBody(part, m, sizing.route));
		}
		return { arguments: Math.min(body, total - reasoning), reasoning };
	}
	function composition() {
		let args = 0, results = 0, reasoning = 0, protectedReasoning = 0;
		for (const m of projection.messages) {
			if (m.role === "toolResult") results += weight(m);
			if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
			const cost = stepCost(m);
			reasoning += cost.reasoning;
			if (snapshot.protectedIds.has(owners.get(m) ?? "")) protectedReasoning += cost.reasoning;
			args += cost.arguments;
		}
		// Stable tool labels are accounted for by materialTokens after message sizing.
		results += material - bodyTokens(projection.messages);
		return {
			protectedReasoning,
			components: { arguments: args, reasoning, results, other: material - args - reasoning - results },
		};
	}
	let foreignSteps = 0, signedTokens = 0;
	for (const m of projection.messages) {
		if (!sizing.route || m.role !== "assistant" || !Array.isArray(m.content) ||
			m.stopReason === "error" || m.stopReason === "aborted") continue;
		if (!native(m, sizing.route)) {
			if (m.content.some(p => p.type === "thinking") || (sourceProtocol(m.api, snapshot.protocolTemplates) === google && geminiSignature(m, google))) foreignSteps++;
			continue;
		}
		signedTokens += signed(m);
	}
	function prefixReview(after: ProjectionOutcome, limit = contextWindow): PrefixReview | undefined {
		const route = sizing.route;
		if (!route || !gptResponses(route) || !modelIdentity(route).prefixSensitive || after === projection) return;
		const first = projection.messages.findIndex((m, i) => {
			const other = after.messages[i];
			return !other || (m !== other && (m.role !== other.role ||
				digest([m.content, m.output, m.command, m.summary]) !== digest([other.content, other.output, other.command, other.summary])));
		});
		if (first < 0) return;
		let exposed = 0;
		for (const m of projection.messages.slice(first)) {
			const id = owners.get(m);
			if (id && snapshot.protectedIds.has(id) && encryptedStep(m, sourceProtocol(m.api, snapshot.protocolTemplates))) exposed += reasoning(m);
		}
		if (!exposed) return;
		const net = material - materialTokens(after);
		const last = latest?.prefixReview;
		const waits = last?.held ? last.waits + 1 : 0;
		// This is a veto on a speculative rewrite, never a trigger. Let the
		// normal planner decide after three confirmed replies or near capacity.
		const held = waits < 3 && net < Math.min(8192, exposed) && !!limit && tokens < limit * 0.9;
		return { first, exposed, net, waits, held };
	}
	const accepted = prior && (prior.raw || prior.state === "calibrated") ? prior.input : undefined;
	return {
		tokens,
		contextWindow,
		state: prior?.state ?? "learning",
		imageBudget: images?.prediction,
		possibleReasoningDrop: latest?.gemini?.possibleReasoningDrop,
		retention: latest?.retention,
		foreignSteps,
		signedTokens,
		composition,
		materialWeights,
		// Read on demand for the local report. Use the same parent + reply +
		// route + endpoint binding as calibration, including earlier tool sets.
		ledger() {
			const totals = {
				matched: bound.size, samples: 0, fresh: 0, prompt: 0, cacheRead: 0, cacheWrite: 0, output: 0,
				unchangedInputs: 0, changedInputs: 0,
				applications: 0, landingPrompt: 0, landingFresh: 0, bound: 0, removed: 0,
			};
			for (const [id, receipt] of bound) {
				if (receipt.inputPrefix?.previous === "unchanged") totals.unchangedInputs++;
				if (receipt.inputPrefix?.previous === "changed") totals.changedInputs++;
				const replay = receipt.retention;
				if (replay?.bound !== undefined) {
					totals.bound += replay.bound;
					totals.removed += replay.removed;
				}
				const sample = counters(snapshot.byId.get(id)?.message?.usage);
				if (!sample) continue;
				const [fresh, read, write] = sample.parts;
				totals.samples++;
				totals.fresh += fresh;
				totals.cacheRead += read;
				totals.cacheWrite += write;
				totals.prompt += sample.prompt;
				totals.output += sample.output;
				if (receipt.cleanup?.applied) {
					totals.applications++;
					totals.landingPrompt += sample.prompt;
					totals.landingFresh += fresh;
				}
			}
			return totals;
		},
		inputComparison: latest?.inputPrefix?.previous,
		wireFixed: !!latest,
		toolTokens: latest?.toolTokens,
		stepCost,
		retentionKey: digest([sizing.replay, [...completed], [...removed]]),
		prefixReview,
		lastReview: latest?.prefixReview,
		reported,
		accepted,
		radius: accepted !== undefined && prior && prior.errors.length >= 8 ? uncertainty(prior) : undefined,
		sizing,
		projectedTokens: (p: ProjectionOutcome) => predict(prior, materialTokens(p) + fixed),
		gain: prior?.gain ?? 1,
		entries,
		material,
		fixed,
		bind,
		weight,
		// Compatibility callback for the pinned export. Only verified entries
		// have any usage in this private view. Never pass it to the transport.
		verified: (route: FeedbackModel) => !!sizing.route && routeKey(route) === routeKey(sizing.route),
		prepare(messages: MessageLike[], prefixReview?: PrefixReview, cleanup?: MeterReceipt["cleanup"]) {
			const body = bodyTokens(messages);
			const steps = sizing.route && gptResponses(sizing.route) ? messages.flatMap(message => {
				const id = owners.get(message);
				return id ? [{ id, message, protected: !!snapshot.protectedIds?.has(id) }] : [];
			}) : undefined;
			return (payload: unknown) => {
				const observeRetention = steps && bindRetention(payload, steps, sizing.route);
				const inputPrefix = steps && compareInput(payload, latest?.inputPrefix);
				const { tokens: actual, hash: wire, toolTokens } = overhead(payload, sizing.count);
				const baseline = latest?.wire === wire ? prior : undefined;
				const gemini = images && sizing.route && prepareGemini({
					api: protocol(sizing.route), payload, messages, images, previous: baseline ? latest?.gemini : undefined, prior: baseline,
					local: body + actual, count: sizing.profile.countText && sizing.count, samples,
				});
				return (reply: MessageLike): MeterReceipt | undefined => {
					const r = sizing.route;
					if (
						!r ||
						reply.provider !== r.provider ||
						reply.model !== r.model ||
						reply.api !== r.api ||
						(reply.stopReason !== "stop" && reply.stopReason !== "toolUse")
					)
						return;
					let witness;
					try {
						witness = outputWitness(reply, sizing.profile);
					} catch {
						/* Optional tokenizer unavailable; keep the transport receipt. */
					}
					const retention = observeRetention?.(reply);
					let local = body + actual;
					if (steps && retention) {
						// Replace the forecast with this request's observed exclusions.
						// Repeated reports are idempotent; restored steps count again.
						const now = new Set(retention.excluded);
						for (const { id, message } of steps)
							if (!completed.has(id) && removed.has(id) !== now.has(id))
								local += measure(message, now.has(id)) - weight(message);
					}
					const result = gemini ? gemini(reply) : { calibration: observe(baseline, local, reply.usage, witness, actual) };
					result.calibration.output = outputEvidence(result.calibration, reply, r, sizing.count);
					return {
						version: 1,
						basis: 2,
						replay: sizing.replay,
						retention,
						inputPrefix,
						prefixReview,
						cleanup: cleanup && { ...cleanup, cacheRead: counters(reply.usage)?.parts[1] },
						scope: sizing.scope,
						loadout: loadout ?? digest(""),
						wire,
						fixed: actual,
						toolTokens,
						reply: signature(reply),
						...result,
					};
				};
			};
		},
	};
}
