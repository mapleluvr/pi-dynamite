/** Working estimates only. Transport allowances are bound independently
 * against the final payload, even if the last request withheld a step. */
import { protocol, sourceProtocol } from "./protocol.ts";
import type { MessageLike } from "./entries.ts";
import type { FeedbackModel } from "./feedback.ts";
import { counters, type Calibration } from "./calibration.ts";
import { releaseReasoning } from "./google-reasoning.ts";
import { geminiSignature } from "./gemini-wire.ts";
import { anthropic, google, object, responses, type Item } from "./transcript.ts";
import { digest } from "./journal.ts";
import { modelIdentity } from "./tokenizer-families.ts";

export function native(m: MessageLike, route: FeedbackModel) {
	return m.role === "assistant" && m.provider === route.provider && m.api === route.api && m.model === route.model;
}

/** A signed Thinking block can bind the entire native Assistant turn,
 * including commentary and every parallel tool call. Empty text is valid. */
export function signedAnthropicCall(m: MessageLike, route: FeedbackModel) {
	return protocol(route) === anthropic && native(m, route) && Array.isArray(m.content) &&
		m.content.some(p => p.type === "toolCall") &&
		m.content.some(p => p.type === "thinking" && typeof p.thinkingSignature === "string" && p.thinkingSignature.trim());
}

export function gptResponses(route: FeedbackModel) {
	return responses(protocol(route)) && modelIdentity(route).gptReplay;
}

export function encryptedStep(m: MessageLike, api = sourceProtocol(m.api)) {
	if (!responses(api) || !Array.isArray(m.content)) return;
	const keys: Item[] = [];
	for (const part of m.content) {
		if (part.type !== "thinking") continue;
		if (!part.thinkingSignature) return;
		try {
			const item = JSON.parse(part.thinkingSignature);
			if (!object(item) || item.type !== "reasoning" || typeof item.id !== "string" || !item.id ||
				typeof item.encrypted_content !== "string" || !item.encrypted_content) return;
			keys.push(item);
		} catch { return; }
	}
	if (keys.length) return keys;
}

/** Pi can save a lone encrypted item when Responses exhausts the output
 * budget before returning usage or a usable assistant turn. There is no
 * message or tool call to pair it with and no output to reserve for replay. */
export function truncatedReasoning(m: MessageLike, api = sourceProtocol(m.api)) {
	if (m.role !== "assistant" || m.stopReason !== "length" || m.rawStopReason !== "incomplete.max_output_tokens" ||
		!m.provider || !m.model || !Array.isArray(m.content) || m.content.length !== 1 ||
		m.content[0]?.type !== "thinking" || m.content[0].thinking !== "" || m.content[0].redacted) return false;
	const u = m.usage;
	if (!object(u) || u.output !== 0 ||
		[u.input, u.reasoning, u.cacheRead, u.cacheWrite, u.totalTokens].some(v => v !== undefined && v !== 0)) return false;
	const item = encryptedStep(m, api)?.[0];
	return !!item && [item.summary, item.content].every(v => v === undefined || (Array.isArray(v) && !v.length));
}

export function signedGptStep(m: MessageLike, api = sourceProtocol(m.api)) {
	return m.role === "assistant" && m.stopReason === "toolUse" && !!m.model && !!m.api && !!m.provider &&
		responses(api) && modelIdentity({ model: m.model, provider: m.provider }).gptReplay &&
		Array.isArray(m.content) && m.content.some(p => p.type === "toolCall") && !!encryptedStep(m, api);
}

// A completed response can lack usable input/cache counters. A split
// recovered this way must still pass the carrier and visible work checks.
function outputSplit(usage: unknown) {
	if (!object(usage)) return;
	const { output, reasoning } = usage;
	if (typeof output === "number" && Number.isSafeInteger(output) &&
		typeof reasoning === "number" && Number.isSafeInteger(reasoning) && reasoning > 0 && output > reasoning)
		return { output, reasoning };
}

/** Check the split against visible work and a signed carrier. Length
 * only vetoes implausible values; it never generates a token count. */
export function signedOutput(m: MessageLike, route: FeedbackModel, count: (s: string) => number,
	bound: boolean): Calibration["output"] {
	if (!native(m, route) || !Array.isArray(m.content) || !["stop", "toolUse"].includes(m.stopReason ?? "")) return;
	const u = bound ? outputSplit(m.usage) : counters(m.usage);
	if (!u?.reasoning) return;
	const google4 = protocol(route) === google && modelIdentity(route).gemini4;
	if (!bound && !google4) return;
	const keys = google4 ? geminiSignature(m, google) : gptResponses(route) ? encryptedStep(m, protocol(route)) : undefined;
	if (!keys) return;
	let length = 0;
	for (const key of keys) {
		if (typeof key === "string") length += key.length;
		else if (object(key) && typeof key.encrypted_content === "string") length += key.encrypted_content.length;
	}
	if (length < 128 || u.reasoning > length * 0.5 + 64) return;
	let visible = 0;
	for (const p of m.content) {
		if (p.type === "text") visible += count(p.text ?? "") + 9;
		if (p.type === "toolCall") {
			const code = !google4 && p.name === "codemode" && p.id?.includes("|ctc_") ? p.arguments?.code : undefined;
			visible += count(typeof code === "string" ? code : JSON.stringify(p.arguments ?? {})) + 11;
		}
	}
	const actual = u.output - u.reasoning;
	if (!actual || Math.abs(actual - visible) > Math.max(128, visible * (google4 ? 0.65 : 0.2))) return;
	return { total: u.output, reasoning: u.reasoning };
}

/** Project only the exact native removal. A Pair edit, replaced argument,
 * whole Assistant reduction or a forged placeholder has its own local cost. */
export function releasedCost(m: MessageLike, original?: MessageLike, sample?: Pick<Calibration, "output">, api = sourceProtocol(m.api)) {
	if (api !== google || !original || !sample?.output || sample.output.reasoning === undefined ||
		geminiSignature(m, api) || !geminiSignature(original, api)) return;
	const projected = releaseReasoning(original, api);
	if (projected === original || digest(projected.content) !== digest(m.content)) return;
	return sample.output.total - sample.output.reasoning;
}

/** Provider input integrity, visible-output plausibility and replay
 * eligibility are separate. Never override a non-unit gain on one channel. */
export function outputEvidence(sample: Calibration, m: MessageLike, route: FeedbackModel, count: (s: string) => number) {
	if (sample.gain !== 1 || !(gptResponses(route) || (protocol(route) === google && modelIdentity(route).gemini4)))
		return sample.output;
	const units = sample.output?.reasoning;
	// Short opaque carriers cannot corroborate a large split. Preserve
	// ordinary accepted counters, checking outliers and isolated replies.
	if (sample.output && (!units || units <= 32768)) return sample.output;
	return signedOutput(m, route, count, true);
}

export type PrefixReview = {
	first: number;
	exposed: number;
	net: number;
	waits: number;
	held: boolean;
};

export type Retention = {
	/** Whole steps only. Keys are local Session entry IDs, never provider IDs. */
	excluded: string[];
	/** Exact unique replay items in Pi's prepared payload. Older receipts lack this denominator. */
	bound?: number;
	removed: number;
	prefix: number;
	tail: number;
	partial: number;
	reasons: Record<string, number>;
};

type Replay = { id: string; message: MessageLike; protected: boolean };

function removals(reply: MessageLike) {
	const ids = new Map<string, string>();
	if (Array.isArray(reply.diagnostics)) for (const d of reply.diagnostics) {
		if (!object(d) || d.type !== "openai_input_transformations" || !object(d.details) ||
			!Array.isArray(d.details.transformations)) continue;
		for (const t of d.details.transformations) {
			if (object(t) && t.type === "reasoning" && t.action === "removed" &&
				typeof t.id === "string" && typeof t.reason === "string") ids.set(t.id, t.reason);
		}
	}
	return ids;
}

/** First bind the full signed items to this outgoing request. A provider
 * response reports removals by ID only. Duplicate IDs and nested lookalikes
 * cannot identify a unique step. A later observation replaces this set. */
export function bindRetention(payload: unknown, steps: Replay[], route?: FeedbackModel) {
	const sent = new Map<string, string | null>();
	if (object(payload) && Array.isArray(payload.input)) for (const row of payload.input) {
		if (object(row) && row.type === "reasoning" && typeof row.id === "string")
			sent.set(row.id, sent.has(row.id) ? null : digest(row));
	}
	const owners = new Set<string>();
	const bound = steps.map(step => {
		const keys = encryptedStep(step.message, route && native(step.message, route) ? protocol(route) : undefined) ?? [];
		const ids = keys.map(k => String(k.id));
		for (const id of ids) {
			if (owners.has(id)) sent.set(id, null);
			owners.add(id);
		}
		return { step, ids, hashes: keys.map(digest) };
	});
	return (reply: MessageLike): Retention => {
		const dropped = removals(reply);
		let boundItems = 0;
		const result: Retention = { excluded: [], removed: 0, prefix: 0, tail: 0, partial: 0, reasons: {} };
		for (const { step, ids, hashes } of bound) {
			if (!ids.length || !ids.every((id, i) => sent.get(id) === hashes[i])) continue;
			boundItems += ids.length;
			const removed = ids.filter(id => dropped.has(id));
			if (!removed.length) continue;
			result.removed += removed.length;
			for (const id of removed) {
				const reason = dropped.get(id)!;
				const group = ["prefix_mismatch", "organization_mismatch", "model_mismatch", "end_user_mismatch",
					"turn_boundary"].includes(reason) ? reason : "other";
				result.reasons[group] = (result.reasons[group] ?? 0) + 1;
			}
			result.prefix = result.reasons.prefix_mismatch ?? 0;
			if (step.protected) result.tail += removed.length;
			if (removed.length === ids.length) result.excluded.push(step.id);
			else result.partial++;
		}
		result.bound = boundItems;
		return result;
	};
}
