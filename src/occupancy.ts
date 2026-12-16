import { observe, predict, uncertainty, type Calibration } from "./calibration.ts";
import { billedPromptTokens } from "./accounting.ts";
import type { DynamiteConfig } from "./config.ts";
import { geminiMeter, modelIdentity } from "./tokenizer-families.ts";
import { geminiSignature } from "./gemini-wire.ts";
import { imageMeter, prepareGemini, type GeminiCheckpoint } from "./gemini-meter.ts";
import { assistantTail, type EntryLike, type MessageLike, tagVisibleText, visibleText } from "./entries.ts";
import { feedbackFor, routeKey, type FeedbackModel } from "./feedback.ts";
import { digest } from "./journal.ts";
import { cachedCounter, materialCounter, outputWitness } from "./material.ts";
import type { ProjectionOutcome } from "./projection.ts";
import type { HostView } from "./runtime.ts";
import type { Snapshot } from "./snapshot.ts";
import type { StoreRecord } from "./store.ts";
import { object, responses } from "./transcript.ts";
import { stableHints } from "./vendor/step-feedback.js";

export type MeterReceipt = {
	version: 1;
	scope: string;
	loadout: string;
	wire: string;
	reply: string;
	fixed: number;
	calibration: Calibration;
	gemini?: GeminiCheckpoint;
};

// Keep only the signature of the observed reply; the host writes its entry ID
// after message_end. Two children of one request anchor can be different replies.
function signature(m: MessageLike) {
	return digest([m.provider, m.api, m.model, m.timestamp, m.stopReason, m.content, m.usage]);
}

export function sizingFor(config: DynamiteConfig, view: HostView, dir: string, previous?: Sizing) {
	const route = view.feedbackModel;
	const profile = feedbackFor(config, route, dir);
	const image = config.tokenProfiles?.find((p) => route && routeKey(p) === routeKey(route))?.imageReserveTokens;
	const gemini = geminiMeter(route);
	// A previously unrecognized alias or non-Responses GPT route priced
	// images at the reserve, even with a manually selected tokenizer.
	const identity = route && modelIdentity(route);
	const changedGrid = route && identity?.grid && (!responses(route.api) || identity.source === "provider alias");
	const media = gemini ? "gemini-v1" : changedGrid ? ["grid-v1", image] : image;
	const scope = digest([route && routeKey(route), view.endpoint ?? "", profile.status, media]);
	if (previous?.scope === scope && previous.profile.countText === profile.countText) return previous;
	const count = cachedCounter(profile.countText);
	const weight = materialCounter(route, count, typeof image === "number" ? image : undefined);
	return { scope, weight, count, profile, route, gemini };
}
type Sizing = {
	scope: string;
	gemini?: number;
	profile: ReturnType<typeof feedbackFor>;
	route?: FeedbackModel;
	count: (s: string) => number;
	weight: ReturnType<typeof materialCounter>;
};

function overhead(payload: unknown, count: Sizing["count"]) {
	if (!object(payload)) return { hash: digest([]), tokens: 0 };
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
	if (object(payload.config)) parts.push(payload.config.systemInstruction, payload.config.tools);
	for (const messages of [payload.input, payload.messages]) {
		if (!Array.isArray(messages)) continue;
		for (const m of messages) {
			if (!object(m)) continue;
			if (m.role === "system" || m.role === "developer") parts.push(m.content);
			if (m.type === "additional_tools" || m.type === "tool_search_output") parts.push(m.tools);
		}
	}
	return {
		hash: digest(parts),
		tokens: parts.reduce<number>(
			(sum, p) => sum + (p === undefined ? 0 : count(typeof p === "string" ? p : JSON.stringify(p))),
			0,
		),
	};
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

export function retentionWeight(sizing: Sizing, records: readonly StoreRecord[], path: EntryLike[] = [], loadout?: string) {
	const lookup = receiptLookup(records, sizing.scope);
	const matched: MeterReceipt[] = [];
	let latest: MeterReceipt | undefined;
	if (sizing.gemini) for (const e of path) {
		const m = e.message;
		if (m?.role !== "assistant" || m.stopReason === "error" || m.stopReason === "aborted") continue;
		latest = lookup(m, e.parentId);
		if (latest) matched.push(latest);
	}
	const prior = loadout === undefined || latest?.loadout === digest(loadout) ? latest?.gemini : undefined;
	const images = sizing.gemini ? imageMeter(prior, matched) : undefined;
	return (m: MessageLike, parent?: string | null) => sizing.weight(m, lookup(m, parent)?.calibration, images?.price);
}

function history(snapshot: Snapshot, records: readonly StoreRecord[], scope: string, loadout?: string) {
	const lookup = receiptLookup(records, scope);
	const bound = new Map<string, MeterReceipt>();
	let latest: MeterReceipt | undefined;
	let reported: number | undefined;
	for (const e of snapshot.visible) {
		if (e.messages.length !== 1 || e.messages[0].role !== "assistant") continue;
		const m = e.messages[0];
		const match = lookup(m, snapshot.byId.get(e.entryId)?.parentId);
		if (match) bound.set(e.entryId, match);
		if (m.stopReason !== "aborted" && m.stopReason !== "error") {
			latest = loadout === undefined || match?.loadout === loadout ? match : undefined;
			reported = latest && billedPromptTokens(m.usage);
		}
	}
	// The pinned feedback export only accepts unmodified complete counters.
	// A changed system/tool template interrupts adjacent growth samples.
	const entries = snapshot.visible.map((e) => {
		if (e.messages.length !== 1 || e.messages[0].role !== "assistant") return e;
		const match = bound.get(e.entryId);
		if (match?.calibration.raw && match.wire === latest?.wire && match.loadout === latest.loadout) return e;
		return { ...e, messages: [{ ...e.messages[0], usage: undefined }] };
	});
	return { latest, entries, bound, reported };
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
	const { latest, entries, bound, reported } = history(snapshot, records, sizing.scope, loadout);
	const prior = latest?.calibration;
	const images = sizing.gemini ? imageMeter(latest?.gemini, bound.values()) : undefined;
	const fixed = latest?.fixed ?? sizing.count(view.feedbackScope ?? "");
	const hints = switched
		? undefined
		: stableHints(snapshot.visible, new Map(), new Set(projection.omittedEntries), snapshot.state.prefix).hints;
	const samples = new WeakMap<MessageLike, Calibration>();
	const labels = new WeakMap<MessageLike, number>();
	function bind(p: ProjectionOutcome) {
		p.messages.forEach((m, i) => {
			if (m.role !== "assistant") return;
			const id = p.owners[i]?.[0];
			const receipt = bound.get(id);
			if (!receipt) return;
			if (images && signature(m) !== receipt.reply) {
				// A final answer can have a generated self-tag. Reproduce that
				// projection exactly before borrowing its original signed output.
				const source = snapshot.byId.get(id)?.message;
				const ordinal = snapshot.ordinals.get(id);
				if (!source || ordinal === undefined || !geminiSignature(m) || !receipt.calibration.output ||
					signature(assistantTail(source, ordinal)) !== signature(m)) return;
				labels.set(m, sizing.count(visibleText(m)) - sizing.count(visibleText(source)));
			}
			samples.set(m, receipt.calibration);
		});
	}
	bind(projection);
	const weight = (m: MessageLike) => Math.max(0, sizing.weight(m, samples.get(m), images?.price) + (labels.get(m) ?? 0));
	const bodyTokens = (messages: MessageLike[]) => messages.reduce((n, m) => n + weight(m), 0);
	// Include previously delivered labels in the effective prompt. Score a new
	// label only when it is actually emitted below, after the planner runs.
	function materialTokens(p: ProjectionOutcome) {
		let total = bodyTokens(p.messages);
		for (const [id, slot] of p.toolSlots) {
			const hint = hints?.get(id);
			if (!hint) continue;
			const shown = tagVisibleText(slot.source, "[#" + slot.ordinal + "] " + hint + " ");
			total += weight(shown) - weight(p.messages[slot.index]);
		}
		return total;
	}
	const material = materialTokens(projection);
	const tokens = predict(prior, material + fixed);
	const contextWindow = view.contextWindow ?? view.usage()?.contextWindow;
	const accepted = prior && (prior.raw || prior.state === "calibrated") ? prior.input : undefined;
	return {
		tokens,
		contextWindow,
		state: prior?.state ?? "learning",
		imageBudget: images?.prediction,
		possibleReasoningDrop: latest?.gemini?.possibleReasoningDrop,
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
		prepare(messages: MessageLike[]) {
			const body = bodyTokens(messages);
			return (payload: unknown) => {
				const { tokens: actual, hash: wire } = overhead(payload, sizing.count);
				const baseline = latest?.wire === wire ? prior : undefined;
				const gemini = images && sizing.route && prepareGemini({
					api: sizing.route.api, payload, messages, images, previous: baseline ? latest?.gemini : undefined, prior: baseline,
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
					return {
						version: 1,
						scope: sizing.scope,
						loadout: loadout ?? digest(""),
						wire,
						fixed: actual,
						reply: signature(reply),
						...(gemini ? gemini(reply) : { calibration: observe(baseline, body + actual, reply.usage, witness, actual) }),
					};
				};
			};
		},
	};
}
