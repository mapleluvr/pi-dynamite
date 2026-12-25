/** Final projection checks. Only an explicit route cap or a one-shot
 * authorization can remove history. Provider limits are observed separately. */
import { bindProtocol, mismatch, protocol, protocolLabel, resolveProtocol } from "./protocol.ts";
import type { MessageLike } from "./entries.ts";
import { GOOGLE_DUMMY } from "./google-reasoning.ts";
import type { DynamiteConfig } from "./config.ts";
import { feedbackFor, type FeedbackModel } from "./feedback.ts";
import { geminiMeter, modelIdentity } from "./tokenizer-families.ts";
import type { ProjectionOutcome } from "./projection.ts";
import type { Snapshot } from "./snapshot.ts";
import { digest } from "./journal.ts";
import { newRecordId, type CutRecord } from "./store.ts";

export const MARKER =
	"<earlier-history>Earlier history omitted. Use ctx_search to locate evidence and ctx_expand to read the original by version or tag.</earlier-history>";
export type Route = FeedbackModel & { contextWindow: number; maxTokens: number; baseUrl?: string };
import {
	anthropic,
	chat,
	google,
	historyField,
	groups,
	checkPairs,
	cutReceipt,
	codexEfforts,
	object,
	hasGoogleId,
	migratedCalls,
	sanitizeSurrogates,
	type Item,
	type Part,
} from "./transcript.ts";
type Counter = (text: string) => number | undefined;
const positive = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0;

export class AdmissionError extends Error {
	readonly code: string;
	readonly estimate?: { total: number; limit: number; boundary: "target" | "input limit" };
	constructor(code: string, message: string, estimate?: AdmissionError["estimate"]) {
		super(message);
		this.code = code;
		this.estimate = estimate;
	}
}

function imageSizing(route: Route) {
	if (modelIdentity(route).grid) return "32 px grid · PNG/JPEG";
	if (geminiMeter(route)) return protocol(route) === chat ? "Large images ~1,120" : "Adaptive · starts at 1,120";
}

// Admission allowance per inline image, independent of working occupancy.
export const DEFAULT_IMAGE_RESERVE = 8192;
export function routePolicy(config: DynamiteConfig, route: Route, agentDir?: string) {
	route = bindProtocol(route, config.protocolTemplates);
	const resolution = resolveProtocol(route.api, config.protocolTemplates);
	const matches = config.tokenProfiles?.filter(
		(p) => p.provider === route.provider && p.model === route.model && p.api === route.api,
	);
	const profile = matches?.length === 1 ? matches[0] : undefined;
	const image = profile?.imageReserveTokens;
	const supported = !!historyField(protocol(route));
	const invalid = config.profileErrors?.find(({ route: p, protocolApi }) =>
		protocolApi !== undefined ? protocolApi === route.api :
			!p || (p.provider === route.provider && p.model === route.model && p.api === route.api),
	);
	const block = invalid ? new AdmissionError("PROFILE", invalid.message) : !supported
		? new AdmissionError(
				"PROTOCOL",
				"Unknown API. Choose a full-history template via /ctx-protocol <template> (global) or change route via /model.",
			)
		: (matches?.length ?? 0) > 1
			? new AdmissionError("PROFILE", "Ambiguous route: select a single token profile in dynamite/config.json")
			: !positive(route.contextWindow)
				? new AdmissionError("WINDOW", "Unknown planning window; check the model configuration")
				: undefined;
	const { status, countText, family, issue, empirical } = feedbackFor(config, route, agentDir);
	return {
		block,
		resolution,
		profile,
		status,
		// A working estimate cannot authorize a cut or relax a hard input cap.
		countText: empirical ? undefined : countText,
		empirical,
		family,
		issue,
		// Chat has no signed reserve control. Only an explicit pause is false.
		output: supported && protocol(route) !== chat ? profile?.trustReasoningOutput !== false : undefined,
		images: supported && image !== "pause" ? (image ?? DEFAULT_IMAGE_RESERVE) : undefined,
		imageSizing: imageSizing(route),
	};
}

export function describeRoute(config: DynamiteConfig, route: Route, agentDir: string) {
	const p = routePolicy(config, route, agentDir);
	const label = [route.provider, route.model, protocolLabel(route.api, config.protocolTemplates)].join(" / ");
	if (p.block) return `[${p.block.code}] ${label}: ${p.block.message}`;
	const conditions: string[] = [];
	if (p.output === false) conditions.push("signed reasoning paused via /dynamite route");
	if (!p.images) conditions.push("inline images paused via /dynamite route");
	if (!p.countText) conditions.push(p.empirical ? "admission: text byte estimate" : "text byte estimate");
	const ceiling = p.profile?.hardInputTokens ?? "provider reported";
	const state = conditions.length ? "CONDITIONAL" : "READY";
	return [
		`[${state}] ${label} · ${p.status}`,
		`signed output: ${p.output === undefined ? "n/a" : p.output ? "bound to signature" : "off"} · inline image reserve: ${p.images ?? "paused"}`,
		`Calibration: adaptive · automatic cut: ${p.countText && p.profile?.hardInputTokens ? "explicit ceiling" : "off"}`,
		...(p.imageSizing ? ["image sizing: " + p.imageSizing] : []),
		"input limit: " + ceiling,
		...conditions,
	].join(" · ");
}

// Responses splits one reply into separate wire items. Each signature
// authenticates its own item; the usage belongs to the issuing reply.
type Reply = {
	output: number;
	reasoning?: number;
	content: MessageLike["content"];
	original: MessageLike["content"];
};
type Binding = { reply: Reply; index: number };

// Bind protocol placeholders independently of output allowances. IDs can
// repeat across completed steps, so match the call group as well as its first
// call. A History Cut can renumber groups but retains the original wire parts.
function googlePlaceholders(projected: ProjectionOutcome, route: Route, payload: unknown) {
	const bound = new Set<Item>();
	if (protocol(route) !== google) return bound;
	const expected = new Map<number, string>();
	let group = 0;
	for (const m of projected.messages) {
		if (m.role !== "assistant" || !Array.isArray(m.content) ||
			m.stopReason === "error" || m.stopReason === "aborted") continue;
		const first = m.content.find(p => p.type === "toolCall");
		if (!first) continue;
		if (m.api === route.api && m.model === route.model && m.provider === route.provider &&
			first.thoughtSignature === GOOGLE_DUMMY)
			expected.set(group, digest([first.name, first.arguments ?? {}, first.id]));
		group++;
	}
	if (!expected.size) return bound;
	group = 0;
	if (object(payload) && Array.isArray(payload.contents)) for (const row of payload.contents) {
		if (!object(row) || row.role !== "model" || !Array.isArray(row.parts)) continue;
		const first = row.parts.find(p => object(p) && object(p.functionCall));
		if (!first) continue;
		const key = expected.get(group++);
		if (key === undefined || first.thoughtSignature !== GOOGLE_DUMMY) continue;
		const { name, args, id } = first.functionCall;
		if (key === digest([name, args, id])) bound.add(first);
	}
	if (bound.size !== expected.size)
		throw new AdmissionError("REASONING", "Google reasoning placeholder missing or changed. Check the projected call.");
	return bound;
}

function allowances(snapshot: Snapshot, projected: ProjectionOutcome, route: Route, trust?: boolean, images?: number) {
	const reasoning = new Map<string, number>();
	const bindings = new Map<string, Binding | null>();
	if (trust)
		for (const [position, msg] of projected.messages.entries()) {
			if (
				msg.role !== "assistant" ||
				msg.provider !== route.provider ||
				msg.model !== route.model ||
				msg.api !== route.api ||
				!Array.isArray(msg.content) ||
				!object(msg.usage) ||
				!positive(msg.usage.output)
			)
				continue;
			const { output, reasoning: detail } = msg.usage;
			const owners = projected.owners[position];
			const original = owners?.length === 1 ? snapshot.byId.get(owners[0])?.message : undefined;
			const reply = {
				original: original?.role === "assistant" ? original.content : undefined,
				output,
				// Pi 1.10 also writes zero when the provider omitted the breakdown.
				reasoning: positive(detail) && detail <= output ? detail : undefined,
				content: msg.content,
			};
			for (const [index, part] of msg.content.entries()) {
				if (protocol(route) === google || protocol(route) === anthropic) {
					const sig = part.thinkingSignature ?? part.thoughtSignature ?? part.textSignature;
					if (!sig || (protocol(route) === google && sig === GOOGLE_DUMMY)) continue;
					const block: Item = part;
					const key =
						part.type === "toolCall"
							? [part.name, part.arguments ?? {}, hasGoogleId(route.model) ? part.id : undefined]
							: block.redacted
								? null
								: sanitizeSurrogates(String(part.text ?? block.thinking ?? ""));
					const hash = digest([part.type, sig, key]);
					reasoning.set(hash, Math.max(msg.usage.output, reasoning.get(hash) ?? 0));
					continue;
				}
				if (part.type !== "thinking" || !part.thinkingSignature) continue;
				let native;
				try {
					native = JSON.parse(part.thinkingSignature);
				} catch {
					continue;
				} // An opaque signature cannot authorize an encrypted wire item.
				if (native?.type === "reasoning" && native.encrypted_content) {
					const key = digest(native);
					bindings.set(key, bindings.has(key) ? null : { reply, index });
				}
			}
		}
	return { reasoning, bindings, images, trust };
}

// No breakdown: credit only matching visible bodies actually present in this
// reply. Leave protocol framing and any projection additions in the wire count.
function remainder(binding: Binding, at: number, list: Item[], tokens: (text: string) => number) {
	const { reply, index } = binding;
	if (reply.reasoning !== undefined) return reply.reasoning;
	const { content, original } = reply;
	if (!Array.isArray(content) || !Array.isArray(original)) return reply.output;
	let visible = 0;
	for (const [i, p] of content.entries()) {
		const w = list[at - index + i];
		const source = original[i];
		if (!w || !source || source.type !== p.type) continue;
		if (p.type === "text" && p.text && source.text && w.type === "message" && w.role === "assistant" &&
			Array.isArray(w.content) && w.content.length === 1 && w.content[0]?.text === p.text) {
			visible += Math.min(tokens(p.text), tokens(source.text));
		}
		if (p.type !== "toolCall" || source.id !== p.id || p.name !== w.name || p.id?.split("|")[0] !== w.call_id) continue;
		if (w.type === "function_call" && typeof w.arguments === "string" &&
			w.arguments === JSON.stringify(p.arguments) && source.arguments)
			visible += Math.min(tokens(w.arguments), tokens(JSON.stringify(source.arguments)));
		if (w.type === "custom_tool_call" && typeof w.input === "string") {
			const input = w.input;
			const key = Object.keys(p.arguments ?? {}).find(k => p.arguments?.[k] === input);
			const raw = key && source.arguments?.[key];
			if (typeof raw === "string") visible += Math.min(tokens(input), tokens(raw));
		}
	}
	return Math.max(0, reply.output - visible);
}

function frames(payload: unknown, api: string, count: Counter, budget?: ReturnType<typeof allowances>,
	placeholders?: ReadonlySet<Item>) {
	if (
		!object(payload) ||
		payload.previous_response_id ||
		payload.conversation ||
		payload.thread ||
		payload.container ||
		payload.cachedContent ||
		(object(payload.config) && payload.config.cachedContent)
	)
		throw new AdmissionError(
			"HISTORY",
			"Unknown payload or server-side history. Select a route that sends full history.",
		);
	const field = historyField(api);
	if (!field)
		throw new AdmissionError("PROTOCOL", "Unsupported request type. Select a full-history route via /model.");
	const list = payload[field];
	if (!Array.isArray(list) || !list.every(object))
		throw new AdmissionError("HISTORY", "Missing full request history. Select a full-history route via /model.");
	const tokens = (s: string) => {
		const n = count(s);
		if (n === undefined || !Number.isSafeInteger(n) || n < 0) throw Error("Input count unavailable");
		return n;
	};
	const weigh = (item: Item) => tokens(JSON.stringify(item) + "\n");
	let fixed = 0;
	for (const key of [
		"tools",
		"tool_choice",
		"response_format",
		"text",
		"instructions",
		"output_config",
		"toolConfig",
		"systemInstruction",
	])
		if (payload[key] !== undefined) fixed += tokens(JSON.stringify([key, payload[key]]) + "\n");
	if (api === google && object(payload.config)) {
		// This hook sees the GenAI SDK arguments, including an AbortSignal.
		const { abortSignal, ...config } = payload.config;
		fixed += weigh(config);
	}
	let uncertain = 0;
	const media = (): never => {
		throw new AdmissionError(
			"MEDIA",
			budget && !budget.images
				? "Inline images paused. Check Image reserve in /dynamite route."
				: "Unsupported media. Use inline PNG, JPEG, GIF or WebP images.",
		);
	};
	const reasoningError = () => new AdmissionError(
		"REASONING",
		budget?.trust === false
			? "Signed reasoning paused. Check Signed reasoning in /dynamite route."
			: "Unmatched or repeated reasoning signature, or missing output count. Check the original route and usage.",
	);
	let signed = 0;
	function opaque(key: string) {
		const weight = budget?.reasoning.get(key);
		if (!weight) throw reasoningError();
		// Anthropic and Gemini pack several signed blocks into one reply.
		// The usage allowance covers the entire assistant once per carrier.
		uncertain += Math.max(0, weight - signed);
		signed = Math.max(signed, weight);
	}
	function image(mime: unknown, data: unknown) {
		if (
			!budget?.images ||
			typeof mime !== "string" ||
			!/^image\/(png|jpe?g|webp|gif)$/i.test(mime) ||
			typeof data !== "string" ||
			!/^[A-Za-z0-9+/]+={0,2}$/.test(data)
		)
			return media();
		uncertain += budget.images;
	}
	// Visit only protocol-owned content fields. Tool arguments and JSON
	// schemas can legitimately contain keys such as "data" or "image_url".
	function blocks(v: unknown, nested = false): unknown {
		if (!Array.isArray(v)) return v;
		const out: Item[] = [];
		for (const p of v) {
			if (!object(p)) return media();
			if (api === google) {
				if (p.thoughtSignature === GOOGLE_DUMMY && !placeholders?.has(p)) throw reasoningError();
				if (object(p.inlineData)) {
					image(p.inlineData.mimeType, p.inlineData.data);
					continue;
				}
				if (p.fileData || p.videoMetadata || p.inline_data || p.file_data) return media();
				const { thoughtSignature, ...visible } = p;
				if (thoughtSignature && thoughtSignature !== GOOGLE_DUMMY) {
					const c = p.functionCall;
					opaque(
						digest(
							object(c)
								? ["toolCall", thoughtSignature, [c.name, c.args, c.id]]
								: [p.thought ? "thinking" : "text", thoughtSignature, p.text],
						),
					);
				}
				if (object(p.functionResponse))
					out.push({
						...visible,
						functionResponse: { ...p.functionResponse, parts: blocks(p.functionResponse.parts, true) },
					});
				else if (typeof p.text === "string" || object(p.functionCall)) out.push(visible);
				else return media();
			} else if (api === anthropic) {
				if (p.type === "image" && object(p.source) && p.source.type === "base64")
					image(p.source.media_type, p.source.data);
				else if (p.type === "tool_result" && !nested) out.push({ ...p, content: blocks(p.content, true) });
				else if (p.type === "redacted_thinking") opaque(digest(["thinking", p.data, null]));
				else if (p.type === "thinking") {
					const { signature, ...visible } = p;
					if (signature) opaque(digest(["thinking", signature, p.thinking]));
					out.push(visible);
				} else if (["text", "tool_use", "tool_addition", "tool_removal"].includes(String(p.type))) out.push(p);
				else return media();
			} else if (["text", "input_text", "output_text", "refusal"].includes(String(p.type))) out.push(p);
			else if (p.type === "image_url" || p.type === "input_image") {
				const url = object(p.image_url) ? p.image_url.url : p.image_url;
				const match = typeof url === "string" ? /^data:([^;]+);base64,(.+)$/i.exec(url) : null;
				if (!match) return media();
				image(match[1], match[2]);
			} else return media();
		}
		return out;
	}
	const seen = new Set<string>();
	const charged = new Set<Reply>();
	if (payload.system !== undefined) fixed += weigh({ system: blocks(payload.system) }) + uncertain;
	const parts = list.map((wire, index): Part => {
		if (wire.type === "item_reference")
			throw new AdmissionError("HISTORY", "Unmeasured server reference. Select a route that sends full history.");
		const before = uncertain;
		signed = 0;
		// Some Responses routes emit an empty encrypted field alongside
		// ordinary summary text. Only an actual opaque item needs an allowance.
		if (wire.encrypted_content != null && wire.encrypted_content !== "") {
			const key = digest(wire);
			const binding = budget?.bindings.get(key);
			if (!binding || seen.has(key)) throw reasoningError();
			seen.add(key);
			if (!charged.has(binding.reply)) {
				charged.add(binding.reply);
				uncertain += remainder(binding, index, list, tokens);
			}
			return { wire, index, weight: uncertain - before };
		}
		const key = api === google ? "parts" : wire.content !== undefined ? "content" : "output";
		const value = wire[key];
		if (
			field === "input" &&
			wire.type === "reasoning" &&
			Array.isArray(value) &&
			value.every((b) => object(b) && b.type === "reasoning_text" && typeof b.text === "string")
		)
			return { wire, index, weight: weigh(wire) };
		const visible = blocks(value);
		return {
			wire,
			index,
			weight: weigh(Array.isArray(visible) ? { ...wire, [key]: visible } : wire) + uncertain - before,
		};
	});
	const total = parts.reduce((sum, p) => sum + p.weight, fixed);
	return { payload, field, parts, total, uncertain, weigh };
}
export const measure = (body: unknown, api: string, count: Counter) => frames(body, api, count).total;

function mapped<T>(read: () => T): T {
	try {
		return read();
	} catch (error) {
		throw new AdmissionError(
			"MAPPING",
			(error instanceof Error ? error.message : "Cannot align this transcript") +
				". No conversion committed. Check the original route via /model or start a new Session and use /ctx-dig.",
		);
	}
}

export function admitRequest(input: {
	payload: unknown;
	route: Route;
	config: DynamiteConfig;
	projected: ProjectionOutcome;
	snapshot: Snapshot;
	authorized: boolean;
	cutTarget?: number;
	ready?: boolean;
	/** A still-editable draft must not silently authorize a larger history cut. */
	appending?: boolean;
	timestamp: string;
}): { payload: unknown; tokens: number; outputLimit?: number; cut?: CutRecord } {
	const { snapshot, projected, config, authorized } = input;
	const route = bindProtocol(input.route, config.protocolTemplates);
	const {
		block,
		profile,
		countText: encoder,
		output,
		images,
	} = routePolicy(config, route, snapshot.identity.agentDir);
	if (block && block.code !== "PROTOCOL") throw block;
	const problem = mismatch(route.api, protocol(route), input.payload);
	if (problem) throw new AdmissionError("PROTOCOL", problem);
	if (block) throw block;
	const count: Counter = encoder ?? ((text) => Buffer.byteLength(text));
	const budget = allowances(snapshot, projected, route, output, images);
	const placeholders = googlePlaceholders(projected, route, input.payload);
	let body = input.payload;
	if (protocol(route) === google && /^(?:openrouter\/)?(?:google\/)?gemini-[34](?:[.:-]|$)/i.test(route.model) &&
		object(body) && Array.isArray(body.contents)) {
		const rows = body.contents;
		const patches = mapped(() => migratedCalls(rows, projected, route));
		if (patches.size) body = { ...body, contents: rows.map((row, index) => {
			const first = patches.get(index);
			if (first === undefined) return row;
			const parts = row.parts.slice();
			const dummy = { ...parts[first], thoughtSignature: GOOGLE_DUMMY };
			placeholders.add(dummy);
			parts[first] = dummy;
			return { ...row, parts };
		}) };
	}
	const { payload, field, parts, total, uncertain, weigh } = frames(body, protocol(route), count, budget, placeholders);
	const explicit =
		protocol(route) === google && object(payload.config)
			? payload.config.maxOutputTokens
			: (payload.max_completion_tokens ?? payload.max_output_tokens ?? payload.max_tokens);
	if ((explicit !== undefined && !positive(explicit)) || payload.model !== route.model)
		throw Error("Selected route or output budget changed; recheck model");
	// Pi and the provider negotiate output. Only an operator policy can
	// turn a local measurement into an input ceiling.
	const limit = profile?.hardInputTokens ?? Infinity;
	if (input.appending && total > limit)
		throw new AdmissionError("CAPACITY",
			"Prepared input ~" + total + " exceeds hardInputTokens " + limit +
			". Shorten or withdraw pending Writes in /dynamite → Changes, then /ctx-continue.");
	const target = Math.min(
		limit,
		authorized ? input.cutTarget ?? Infinity : Infinity,
		config.threshold.mode === "tokens"
			? config.threshold.tokens
			: Math.floor((route.contextWindow * config.threshold.percentage) / 100),
	);
	const unmanaged = !snapshot.state.managed && snapshot.visible.some(e =>
		e.messages.some(m => m.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted"));
	const takeover = (unmanaged || authorized) && total > target;
	if (!encoder && (takeover || total > limit) && !input.ready)
		throw new AdmissionError(
			"ENCODER",
			`Conservative byte estimate ${total} exceeds ${takeover ? "target " + target : "input limit " + limit}. Check /ctx-check and configure a verified encoding, select a larger window, or use /new then /ctx-dig. History Cut requires an encoder.`,
			{ total, limit: takeover ? target : limit, boundary: takeover ? "target" : "input limit" },
		);
	if (takeover && !authorized)
		throw new AdmissionError(
			"TAKEOVER",
			`Existing history ~${total}, target ${target}. For history from another manager, use /new then /ctx-dig [topic]. Otherwise inspect the branch; use /ctx-takeover cut or raise the target before /ctx-continue.`,
		);
	mapped(() => checkPairs(parts, route, projected));
	if (!takeover && total <= limit) return { payload, tokens: total, outputLimit: explicit };
	// At this point native conversion has finished. Applying a different plan
	// needs a fresh conversion, including the host's call IDs and signatures.
	// Never cut additional history or mark the ready plan as applied instead.
	if (input.ready)
		throw new AdmissionError(
			"FLUSH",
			"Final payload needs space and changes are ready. Use /ctx-flush, then /ctx-continue to remeasure before cutting history.",
		);
	if (!authorized && (!profile?.hardInputTokens || total - uncertain <= profile.hardInputTokens))
		throw new AdmissionError(
			"CAPACITY",
			`Input ~${total} exceeds configured hardInputTokens ${limit}. Check /dynamite route or authorize /ctx-takeover cut.`,
		);
	const { units, old, fallback, levels } = mapped(() => groups(parts, projected, snapshot, route, MARKER));
	const marker =
		field === "contents"
			? { role: "user", parts: [{ text: MARKER }] }
			: {
					role: "user",
					content: [{ type: field === "input" ? "input_text" : "text", text: MARKER }],
				};
	const remove = new Set<number>();
	const droppedPositions = new Map<number, number>();
	const ids = new Set(snapshot.state.cut?.ids);
	if (old) {
		remove.add(old.index);
		droppedPositions.set(old.index, 1);
	}
	let remaining = total - (old?.weight ?? 0) + weigh(marker);
	let tail = 0;
	for (const g of units.slice().reverse()) {
		if (tail < config.protectedTail.tokens) g.fixed = true;
		tail += g.parts.reduce((sum, p) => sum + p.weight, 0);
	}
	for (const g of units) {
		if (remaining <= target) break;
		if (g.fixed || !g.parts.length) continue;
		droppedPositions.set(g.parts[0].index, g.positions);
		for (const id of g.ids) ids.add(id);
		for (const p of g.parts) {
			remaining -= p.weight;
			remove.add(p.index);
		}
	}
	if (remaining > limit || (takeover && remaining > target) || remaining >= total || !remove.size)
		throw new AdmissionError(
			"MANDATORY",
			`Mandatory input and protected tail require ~${remaining} tokens. Shorten current input, raise available capacity or start a new Session.`,
		);
	const efforts =
		protocol(route) === "openai-codex-responses"
			? mapped(() => codexEfforts(payload, parts, levels, remove))
			: undefined;
	const revised: Item[] = [];
	const inject = (at: number) => {
		const update = efforts?.before.get(at);
		if (update) {
			revised.push(update);
			remaining += weigh(update);
		}
	};
	// Pi 1.10 assigns unsigned assistant text fallback IDs by transcript position.
	// Emit the same ID that conversion of the committed cut will produce next
	// time. Never alter native item signatures, call IDs or result identities.
	let delta = 0,
		inserted = false;
	for (const p of parts) {
		if (efforts?.skip.has(p.index)) {
			remaining -= p.weight;
			continue;
		}
		inject(p.index);
		if (remove.has(p.index)) {
			delta += droppedPositions.get(p.index) ?? 0;
			if (!inserted) {
				revised.push(marker);
				delta--;
				inserted = true;
			}
			continue;
		}
		const original = fallback.get(p.index);
		const wire =
			original === undefined
				? p.wire
				: { ...p.wire, id: "msg_pi_" + (original.position - delta) + original.suffix };
		if (original !== undefined) remaining += weigh(wire) - p.weight;
		const retained = p.address ? mapped(() => cutReceipt(p, ids)) : wire;
		if (retained !== wire)
			remaining += frames({ [field]: [retained] }, protocol(route), count, budget, placeholders).parts[0].weight - p.weight;
		revised.push(retained);
	}
	inject(parts.length);
	const outgoing = {
		...payload,
		...(efforts?.reasoning ? { reasoning: efforts.reasoning } : {}),
		[field]: revised,
	};
	const final = frames(outgoing, protocol(route), count, budget, placeholders);
	mapped(() => checkPairs(final.parts, route));
	if (
		final.total !== remaining ||
		final.total > limit ||
		(takeover && final.total > target) ||
		final.total >= total
	)
		throw Error("Final projection exceeded input allowance");
	const sources = snapshot.alignmentEntries.filter((e) => ids.has(e.entryId));
	if (
		sources.length !== ids.size ||
		!sources.every((e) => snapshot.ordinals.has(e.entryId) && snapshot.byId.has(e.entryId))
	)
		throw Error("Cut source unavailable");
	const cut: CutRecord = {
		type: "cut",
		id: newRecordId(),
		timestamp: input.timestamp,
		atHostEntryId: snapshot.leafId,
		marker: MARKER,
		ids: sources.map((e) => e.entryId),
		fingerprint: digest(sources.map((e) => [e.entryId, e.messages])),
	};
	return { payload: outgoing, tokens: final.total, outputLimit: explicit, cut };
}
