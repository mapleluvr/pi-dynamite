import { protocol } from "./protocol.ts";
import { createHash } from "node:crypto";
import type { Calibration } from "./calibration.ts";
import { visibleText, type MessageLike, type MessagePart } from "./entries.ts";
import type { FeedbackModel } from "./feedback.ts";
import { object, responses } from "./transcript.ts";
import { geminiImages } from "./gemini-media.ts";
import { geminiMeter, modelIdentity } from "./tokenizer-families.ts";
import { geminiSignature } from "./gemini-wire.ts";
import { native } from "./reasoning.ts";
import { DEFAULT_IMAGE_RESERVE } from "./admission.ts";

type Counter = (text: string) => number | undefined;

// Bound header reads. An unfamiliar or malformed file gets the configured
// allowance; no decoder, network lookup or base64-length estimate.
export function dimensions(data: string): [number, number] | undefined {
	const b = Buffer.from(data.slice(0, 87384), "base64");
	if (
		b.length >= 33 &&
		b.readBigUInt64BE(0) === 0x89504e470d0a1a0an &&
		b.readUInt32BE(8) === 13 &&
		b.toString("ascii", 12, 16) === "IHDR"
	)
		return [b.readUInt32BE(16), b.readUInt32BE(20)];
	if (b.length < 4 || b.readUInt16BE(0) !== 0xffd8) return;
	let i = 2;
	while (i + 9 < b.length && b[i++] === 0xff) {
		while (b[i] === 0xff) i++;
		if (i + 8 >= b.length) return;
		const kind = b[i++];
		const size = b.readUInt16BE(i);
		if (size < 2 || size + i > b.length) return;
		if (kind >= 0xc0 && kind <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(kind) && size >= 8)
			return [b.readUInt16BE(i + 5), b.readUInt16BE(i + 3)];
		i += size;
	}
}

function image(data: unknown, fallback: number) {
	if (typeof data !== "string") return fallback;
	const size = dimensions(data);
	if (!size || size.some((n) => n <= 0 || n > 65535)) return fallback;
	return Math.floor((6 * Math.ceil(size[0] / 32) * Math.ceil(size[1] / 32)) / 5) + 1;
}

function nativeCode(p: { name?: string; id?: string; arguments?: Record<string, unknown> }) {
	return p.name === "codemode" && p.id?.includes("|ctc_") && typeof p.arguments?.code === "string"
		? p.arguments.code
		: undefined;
}

/** Use the same wire representation for material weights and the workbench attribution. */
export function argumentBody(p: MessagePart, m: MessageLike, route?: FeedbackModel) {
	const code = route && native(m, route) && responses(protocol(route)) ? nativeCode(p) : undefined;
	return code ?? JSON.stringify(p.arguments ?? {});
}

/** Independent output-channel witness, never synthesized from the reported prompt. */
export function outputWitness(m: MessageLike, profile: { countText?: Counter; family?: string }) {
	if (
		!profile.countText ||
		profile.family !== "o200k_base" ||
		!responses(m.api ?? "") ||
		!modelIdentity({ provider: m.provider, model: m.model ?? "" }).grid ||
		!Array.isArray(m.content) ||
		!object(m.usage) ||
		typeof m.usage.reasoning !== "number"
	)
		return;
	const body = m.content.filter((p) => p.type !== "thinking");
	const call = body.at(-1);
	if (!call || call.type !== "toolCall" || body.length > 2 || (body.length === 2 && body[0].type !== "text")) return;
	const code = nativeCode(call);
	const arg = profile.countText(code ?? JSON.stringify(call.arguments ?? {}));
	const text = body.length === 2 ? profile.countText(body[0].text ?? "") : 0;
	if (arg === undefined || text === undefined) return;
	return arg + text + (code === undefined ? 13 : 11) + (body.length - 1) * 7 + (m.usage.reasoning ? 2 : 0);
}

// Cache only fingerprints and counts for the active tokenizer. Avoid retaining
// tool results, credentials, or a second copy of the conversation.
export function cachedCounter(encode?: Counter) {
	// A full historical traversal is larger than any fixed FIFO eventually.
	// The admission check builds an independent snapshot without the projected
	// messages. Retain both preceding passes so those texts survive the check.
	// A branch left behind ages out; only fingerprints and counts are retained.
	let older = new Map<string, number>(), previous = new Map<string, number>(), current = new Map<string, number>();
	const count = (text: string) => {
		if (!text) return 0;
		if (!encode) return Math.ceil(text.length / 4);
		const key = createHash("sha256").update(text).digest("hex");
		const hit = current.get(key) ?? previous.get(key) ?? older.get(key);
		if (hit !== undefined) {
			current.set(key, hit);
			return hit;
		}
		let size;
		try {
			size = encode(text);
		} catch {
			/* degrade to a local estimate */
		}
		if (size === undefined || !Number.isSafeInteger(size) || size < 0) return Math.ceil(text.length / 4);
		current.set(key, size);
		return size;
	};
	count.beginPass = () => {
		older = previous;
		previous = current;
		current = new Map();
	};
	return count;
}

/** Assistant-to-input projection, separate from conservative wire admission.
 * Never count the original output on top of serialized visible material. */
export function materialCounter(route?: FeedbackModel, count?: Counter, reserve = DEFAULT_IMAGE_RESERVE) {
	const tokens = (s: string) => count?.(s) ?? Math.ceil(s.length / 4);
	const grid = route && modelIdentity(route).grid;
	const gemini = geminiMeter(route) && geminiImages(dimensions);
	return (m: MessageLike, sample?: Pick<Calibration, "output">, price = gemini?.price, withheld = false): number => {
		if (
			(m.role === "assistant" && (m.stopReason === "error" || m.stopReason === "aborted")) ||
			(m.role === "bashExecution" && m.excludeFromContext)
		)
			return 0;
		const text = visibleText(m);
		const assistant = m.role === "assistant";
		const same = route && native(m, route);
		if (!withheld && gemini && same && sample?.output && geminiSignature(m, protocol(route))) return sample.output.total;
		let size = (text ? tokens(text) : 0) + (price?.(m) ?? 0);
		let frame = m.role === "toolResult" ? 11 : assistant && !text ? 0 : 9;
		let reasoning = 0;
		let opaque = false;
		if (Array.isArray(m.content))
			for (const p of m.content) {
				if (p.type === "image" && !price) size += grid ? image(p.data, reserve) : reserve;
				if (p.type === "toolCall") {
					size += tokens(argumentBody(p, m, route));
					frame += 11;
				}
				if (p.type === "thinking" && !withheld && (!route || same)) {
					if (!gemini && same && p.thinkingSignature) opaque = true;
					if (p.thinking) reasoning += tokens(p.thinking);
				}
			}
		// Only the matching receipt can supply opaque costs. A legacy or
		// hook-modified message can contain arbitrary counters in m.usage.
		if (opaque && sample?.output) {
			const { total, reasoning: detail } = sample.output;
			reasoning = detail || Math.max(reasoning, total - size);
		}
		return size + frame + reasoning;
	};
}
