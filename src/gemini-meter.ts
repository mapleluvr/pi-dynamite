import { counters, observe, predict, type Calibration } from "./calibration.ts";
import type { MessageLike } from "./entries.ts";
import { geminiImages, type MediaState } from "./gemini-media.ts";
import { digest } from "./journal.ts";
import { dimensions, googleSignature } from "./material.ts";
import { object } from "./transcript.ts";

export type GeminiCheckpoint = {
	length: number;
	prefix: string;
	media: MediaState;
	textErrors: number[];
	possibleReasoningDrop?: number;
};

export function imageMeter(previous?: GeminiCheckpoint, history: Iterable<{ gemini?: GeminiCheckpoint }> = []) {
	const errors = previous?.textErrors ?? [];
	// Measure noise per request, not per picture. Never use an image residual
	// or a quarantined observation to widen the band.
	const p95 = errors.slice().sort((a, b) => a - b)[Math.ceil(errors.length * 0.95) - 1];
	const noise = errors.length < 12 ? 304 : Math.min(448, Math.max(96, p95));
	return geminiImages(dimensions, previous?.media, Array.from(history).flatMap(r => r.gemini?.media.charges ?? []), noise);
}

// Google 3+ can put images inside a functionResponse or in a user part.
function inlineImages(contents: unknown[]) {
	let count = 0;
	for (const row of contents) {
		if (!object(row) || !Array.isArray(row.parts)) continue;
		for (const p of row.parts) {
			if (!object(p)) continue;
			if (p.inlineData) count++;
			const response = p.functionResponse;
			if (object(response) && Array.isArray(response.parts))
				count += response.parts.filter(part => object(part) && part.inlineData).length;
		}
	}
	return count;
}

type Preparation = {
	payload: unknown;
	messages: MessageLike[];
	images: ReturnType<typeof imageMeter>;
	previous?: GeminiCheckpoint;
	prior?: Calibration;
	local: number;
	count?: (text: string) => number;
	samples: WeakMap<MessageLike, Calibration>;
};

// JSON argument serialization and provider framing differ. This is only a
// gross outlier check; a proxy cannot be used as a precise gain witness.
function implausibleOutput(reply: MessageLike, u: ReturnType<typeof counters>, count: Preparation["count"]) {
	if (!count || !u || !Array.isArray(reply.content)) return false;
	let visible = 0;
	for (const p of reply.content) {
		if (p.type === "text") visible += count(p.text ?? "");
		if (p.type === "toolCall") visible += count(JSON.stringify(p.arguments ?? {})) + 11;
	}
	const margin = u.reasoning === undefined ? 32768 : 2048;
	return u.output - (u.reasoning ?? 0) > Math.max(margin, visible * 2 + 256);
}

function completedReasoning(messages: MessageLike[], samples: Preparation["samples"]) {
	let total = 0, completed = 0;
	for (const m of messages) {
		if (m.role === "user") completed = total;
		const n = samples.get(m)?.output?.reasoning;
		if (n && googleSignature(m)) total += n;
	}
	return completed;
}

function comparePrefix({ payload, messages, previous, prior, samples }: Preparation) {
	const contents = object(payload) && Array.isArray(payload.contents) ? payload.contents : [];
	const length = contents.length;
	const prefix = digest(contents);
	const last = prior && messages.find(m => samples.get(m) === prior);
	const rewritten = !!previous?.length && length > 0 &&
		(length < previous.length || digest(contents.slice(0, previous.length)) !== previous.prefix);
	const append = !!previous?.length && !!last && !rewritten && length > previous.length;
	const added = append ? contents.slice(previous.length) : [];
	const signed = last && googleSignature(last);
	const carried = signed && added.some(row => object(row) && row.role === "model" &&
		Array.isArray(row.parts) && row.parts.some(p => object(p) && p.thoughtSignature === signed));
	const output = append && prior?.raw && carried ? prior.output?.total : undefined;
	return { prefix, length, rewritten, append, output, images: inlineImages(added) };
}

export function prepareGemini(request: Preparation) {
	const { messages, images, previous, prior, local, count, samples } = request;
	const wire = comparePrefix(request);
	const { prefix, length, append } = wire;
	// Old unmeasured material may have accounted for the whole learned
	// offset. After a projection change compare against the new body.
	const baseline = wire.rewritten ? undefined : prior;
	const pending = images.pending(messages);
	const comparable = prior && wire.output && wire.images === pending.count ? prior.input + wire.output : undefined;
	const policy = { append, fallback: !count, mediaAllowance: comparable ? pending.allowance : 0 };
	const forecast = predict(baseline, local);
	const completed = append ? completedReasoning(messages, samples) : 0;
	return (reply: MessageLike) => {
		const u = counters(reply.usage);
		const delta = u && u.prompt - forecast;
		// Cache misses alone say nothing about retention. Quarantine a drop
		// matching known completed turns, even if an image tier also fits.
		const possibleReasoningDrop = completed >= 1024 && delta !== undefined &&
			Math.abs(delta + completed) <= Math.min(512, completed / 5) ? completed : undefined;
		const suspect = possibleReasoningDrop || implausibleOutput(reply, u, count);
		const measure = (offset: number) => observe(baseline, local + offset, suspect ? undefined : reply.usage,
			undefined, 0, policy);
		// The media fit cannot make an otherwise rejected report credible.
		const initial = measure(0);
		const eligible = !!(initial.raw && comparable && u && u.prompt >= comparable &&
			(count || !pending.count));
		const proposal = pending.proposal(eligible, delta);
		const calibration = proposal.adjustment ? measure(proposal.adjustment) : initial;
		const media = calibration.raw ? proposal.media : pending.proposal(false).media;
		let textErrors = previous?.textErrors ?? [];
		if (eligible && !pending.count)
			textErrors = [...textErrors.slice(-23), Math.abs(initial.input - forecast)];
		return {
			calibration: calibration.raw ? calibration : initial,
			gemini: { prefix, length, media, textErrors, possibleReasoningDrop },
		};
	};
}
