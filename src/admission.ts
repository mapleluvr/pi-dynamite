/** Last HTTP payload guard. A declared window is a conservative stop, never
 * evidence for silently discarding history. Only a route-bound local hard cap
 * (or a user-authorized takeover) permits a cut in this adapter. */
import type { DynamiteConfig } from "./config.ts";
import { feedbackFor, type FeedbackModel } from "./feedback.ts";
import type { ProjectionOutcome } from "./projection.ts";
import type { Snapshot } from "./snapshot.ts";
import { digest } from "./journal.ts";
import { newRecordId, type CutRecord } from "./store.ts";

export const MARKER =
	"<earlier-history>Earlier history omitted. Use ctx_search to locate evidence and ctx_expand to read the original by version or tag.</earlier-history>";
export type Route = FeedbackModel & { contextWindow: number; maxTokens: number };
type Item = Record<string, unknown>;
type Counter = (text: string) => number | undefined;
type Part = { wire: Item; weight: number; index: number };
const object = (v: unknown): v is Item => !!v && typeof v === "object" && !Array.isArray(v);
const positive = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0;

// Never tokenize ciphertext or base64 as prose. An original output is a
// conservative allowance for its signed reasoning; it may include visible
// text and arguments already counted on the wire. Track that uncertainty.
function allowances(projected: ProjectionOutcome, route: Route, trust?: boolean, images?: number) {
	const reasoning = new Map<string, number>();
	if (trust)
		for (const msg of projected.messages) {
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
			for (const part of msg.content) {
				if (part.type !== "thinking" || !part.thinkingSignature) continue;
				const native = JSON.parse(part.thinkingSignature);
				if (native?.type === "reasoning" && native.encrypted_content)
					reasoning.set(digest(native), msg.usage.output);
			}
		}
	return { reasoning, images };
}

function frames(payload: unknown, api: string, count: Counter, budget?: ReturnType<typeof allowances>) {
	if (!object(payload) || payload.previous_response_id || payload.conversation)
		throw Error("Unknown payload or server-side history; send full history");
	const field = api === "openai-completions" ? "messages" : api === "openai-responses" ? "input" : undefined;
	if (!field) throw Error("Capacity guard requires a supported full-history OpenAI route");
	const list = payload[field];
	if (!Array.isArray(list) || !list.every(object)) throw Error("Missing full request history");
	const tokens = (s: string) => {
		const n = count(s);
		if (n === undefined || !Number.isSafeInteger(n) || n < 0) throw Error("Input count unavailable");
		return n;
	};
	const weigh = (item: Item) => tokens(JSON.stringify(item) + "\n");
	let fixed = 0;
	for (const key of ["tools", "tool_choice", "response_format", "text", "instructions"])
		if (payload[key] !== undefined) fixed += tokens(JSON.stringify([key, payload[key]]) + "\n");
	let uncertain = 0;
	const parts = list.map((wire, index): Part => {
		const content = wire.content ?? wire.output;
		if (wire.type === "item_reference") throw Error("Unmeasured server reference; send full history");
		if (wire.encrypted_content !== undefined) {
			const weight = budget?.reasoning.get(digest(wire));
			if (!weight)
				throw Error("Unbound reasoning signature or missing trusted output; inspect the original route");
			uncertain += weight;
			return { wire, index, weight };
		}
		let weight = 0;
		if (Array.isArray(content)) {
			const visible = content.filter((p) => {
				if (object(p) && /^(text|input_text|output_text|refusal)$/.test(String(p.type))) return true;
				if (object(p) && (p.type === "image_url" || p.type === "input_image") && budget?.images) {
					const url = object(p.image_url) ? p.image_url.url : p.image_url;
					if (typeof url === "string" && url.startsWith("data:image/")) {
						weight += budget.images;
						uncertain += budget.images;
						return false;
					}
				}
				throw Error("Unmeasured media: set a route image allowance or use a text-only Session");
			});
			if (weight)
				return {
					wire,
					index,
					weight: weight + weigh({ ...wire, [wire.content ? "content" : "output"]: visible }),
				};
		}
		return { wire, index, weight: weigh(wire) };
	});
	const total = parts.reduce((sum, p) => sum + p.weight, fixed);
	return { payload, field, parts, total, uncertain, weigh };
}
export const measure = (body: unknown, api: string, count: Counter) => frames(body, api, count).total;

function checkPairs(parts: Part[]) {
	const pending = new Set<string>();
	const call = (id: unknown) => {
		if (typeof id !== "string" || !id || pending.has(id)) throw Error("Invalid call identity");
		pending.add(id);
	};
	for (const { wire: m } of parts) {
		if (m.type === "function_call" || m.type === "custom_tool_call") call(m.call_id);
		else if (m.role === "tool" || m.type === "function_call_output" || m.type === "custom_tool_call_output") {
			const id = m.call_id ?? m.tool_call_id;
			if (typeof id !== "string" || !pending.delete(id)) throw Error("Unpaired tool result");
		} else if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
			for (const c of m.tool_calls) call(object(c) && c.id);
		} else if (m.role === "user" && pending.size) throw Error("Interrupted tool pair");
	}
	if (pending.size) throw Error("Missing paired tool result");
}

type Group = { ids: string[]; parts: Part[]; fixed: boolean };
/** Joining by message position is allowed only when the protocol expansion
 * accounts for every item. Host instructions never join a removable group. */
function groups(parts: Part[], projected: ProjectionOutcome, snapshot: Snapshot) {
	const body = parts.filter(
		(p) =>
			!["system", "developer"].includes(String(p.wire.role)) &&
			!["configuration_update", "tool_search_call", "tool_search_output"].includes(String(p.wire.type)),
	);
	const units: Group[] = [];
	const fallback = new Map<number, { index: number; suffix: string }>();
	let at = 0,
		old: Part | undefined;
	const user = snapshot.visible
		.slice()
		.reverse()
		.find((e) => e.messages.some((m) => m.role === "user"))?.entryId;
	for (const [i, msg] of projected.messages.entries()) {
		// Pi omits failed attempts during its transcript conversion.
		if (msg.role === "assistant" && (msg.stopReason === "aborted" || msg.stopReason === "error")) continue;
		const ids = projected.owners[i],
			p = body[at];
		if (!p) throw Error("Incomplete wire mapping; inspect the Session");
		const m = p.wire;
		if (!ids.length) {
			if (old || !snapshot.state.cut || m.role !== "user" || !JSON.stringify(m.content).includes(MARKER))
				throw Error("Unbound host message; cannot cut");
			old = p;
			at++;
			continue;
		}
		const first = at;
		if (msg.role === "assistant") {
			if (
				m.type === "message" ||
				m.type === "function_call" ||
				m.type === "reasoning" ||
				m.type === "custom_tool_call"
			) {
				if (!Array.isArray(msg.content)) throw Error("Unknown assistant format");
				let textIndex = 0;
				for (const part of msg.content) {
					const item = body[at]?.wire;
					if (part.type === "thinking") {
						if (item?.type !== "reasoning") continue;
						if (!part.thinkingSignature || digest(JSON.parse(part.thinkingSignature)) !== digest(item))
							throw Error("Thinking signature mismatch");
					} else if (part.type === "text") {
						if (item?.type !== "message" || item.role !== "assistant") throw Error("Assistant wire mismatch");
						const suffix = textIndex ? "_" + textIndex : "";
						if (!part.textSignature && item.id === "msg_pi_" + i + suffix)
							fallback.set(body[at].index, { index: i, suffix });
						textIndex++;
					} else if (part.type === "toolCall") {
						if (
							!item ||
							!["function_call", "custom_tool_call"].includes(String(item.type)) ||
							item.call_id !== part.id?.split("|")[0] ||
							item.name !== part.name
						)
							throw Error("Call mapping mismatch");
					} else throw Error("Unknown assistant part");
					at++;
				}
				if (first === at) throw Error("Empty assistant mapping");
			} else {
				if (m.role !== "assistant") throw Error("Assistant wire mismatch");
				at++;
			}
		} else if (msg.role === "toolResult") {
			if (m.role !== "tool" && m.type !== "function_call_output" && m.type !== "custom_tool_call_output")
				throw Error("Tool wire mismatch");
			at++;
		} else {
			if (m.role !== "user") throw Error("Host boundary mismatch");
			at++;
		}
		const segment = body.slice(first, at);
		const mandatory =
			ids.some((id) => id === user || snapshot.protectedIds.has(id) || snapshot.boundaryIds.has(id)) ||
			!["user", "assistant", "toolResult"].includes(msg.role);
		const step = snapshot.stepByEntry.get(ids[0]);
		const prior = units.at(-1);
		if (prior && snapshot.stepByEntry.get(prior.ids.at(-1)!) === step) {
			prior.ids.push(...ids);
			prior.parts.push(...segment);
			prior.fixed ||= mandatory;
		} else units.push({ ids: [...ids], parts: segment, fixed: mandatory });
	}
	if (at !== body.length) throw Error("Unknown wire additions; inspect the final request before cutting");
	return { units, old, fallback };
}

export function admitRequest(input: {
	payload: unknown;
	route: Route;
	config: DynamiteConfig;
	projected: ProjectionOutcome;
	snapshot: Snapshot;
	authorized: boolean;
	ready?: boolean;
	timestamp: string;
}): { payload: unknown; tokens: number; cut?: CutRecord } {
	const { snapshot, projected, config, route, authorized } = input;
	const profiles = config.tokenProfiles?.filter(
		(p) => p.provider === route.provider && p.model === route.model && p.api === route.api,
	);
	if (profiles && profiles.length > 1) throw Error("Ambiguous route: select a single token profile");
	const profile = profiles?.[0];
	const encoder = feedbackFor(config, route).countText;
	if (!positive(route.contextWindow) || !positive(route.maxTokens))
		throw Error("Unknown capacity; verify model window and output allowance");
	const count: Counter = encoder ?? ((text) => Buffer.byteLength(text));
	const budget = allowances(projected, route, profile?.trustUsage, profile?.imageReserveTokens);
	const { payload, field, parts, total, uncertain, weigh } = frames(input.payload, route.api, count, budget);
	const explicit = payload.max_completion_tokens ?? payload.max_output_tokens ?? payload.max_tokens;
	if ((explicit !== undefined && !positive(explicit)) || payload.model !== route.model)
		throw Error("Selected route or output budget changed; recheck model");
	// Sign-in routes omit max_output_tokens. An explicit input ceiling already
	// includes the operator's output reserve; model.maxTokens is a maximum.
	const reserve = explicit ?? (profile?.hardInputTokens ? 0 : route.maxTokens);
	const limit = Math.min(profile?.hardInputTokens ?? Infinity, route.contextWindow - reserve);
	const target = Math.min(
		limit,
		config.threshold.mode === "tokens"
			? config.threshold.tokens
			: Math.floor((route.contextWindow * config.threshold.percentage) / 100),
	);
	if (limit <= 0) throw Error("No input capacity after output reservation");
	const unmanaged =
		!snapshot.state.managed && snapshot.visible.some((e) => e.messages.some((m) => m.role === "assistant"));
	const takeover = unmanaged && total > target;
	if (takeover && !authorized)
		throw Error(
			`Existing history ~${total}, target ${target}, input ceiling ${limit}. Inspect the branch; use /ctx-takeover cut or raise the target and retry.`,
		);
	if (!takeover && total <= limit) return { payload, tokens: total };
	// At this point native conversion has finished. Applying a different plan
	// needs a fresh conversion, including the host's call IDs and signatures.
	// Never cut additional history or mark the ready plan as applied instead.
	if (input.ready)
		throw Error(
			"Final payload needs space and changes are ready. Use /ctx-flush, then retry to remeasure before cutting history.",
		);
	if (
		!encoder ||
		(!authorized && (!profile?.hardInputTokens || total - uncertain <= profile.hardInputTokens))
	)
		throw Error(
			`Input ~${total} exceeds safe estimate ${limit}. Verify the tokenizer and window or authorize /ctx-takeover cut.`,
		);
	checkPairs(parts);
	const { units, old, fallback } = groups(parts, projected, snapshot);
	const marker = {
		role: "user",
		content: [{ type: field === "input" ? "input_text" : "text", text: MARKER }],
	};
	const remove = new Set<number>();
	const ids = new Set(snapshot.state.cut?.ids);
	if (old) remove.add(old.index);
	let remaining = total - (old?.weight ?? 0) + weigh(marker);
	let tail = 0;
	for (const g of units.slice().reverse()) {
		if (tail < config.protectedTail.tokens) g.fixed = true;
		tail += g.parts.reduce((sum, p) => sum + p.weight, 0);
	}
	for (const g of units) {
		if (remaining <= target) break;
		if (g.fixed) continue;
		for (const id of g.ids) ids.add(id);
		for (const p of g.parts) {
			remaining -= p.weight;
			remove.add(p.index);
		}
	}
	if (remaining > limit || (takeover && remaining > target) || remaining >= total || !remove.size)
		throw Error(
			`Mandatory input and protected tail require ~${remaining} tokens. Shorten current input, raise available capacity or start a new Session.`,
		);
	const revised: Item[] = [];
	// Pi 1.10 assigns unsigned assistant text fallback IDs by transcript position.
	// Emit the same ID that conversion of the committed cut will produce next
	// time. Never alter native item signatures, call IDs or result identities.
	const removed = new Set(ids);
	let position = 0,
		inserted = false;
	const positions = projected.owners.map((group) => {
		if (!group.length || group.some((id) => removed.has(id))) {
			if (!inserted) {
				position++;
				inserted = true;
			}
			return -1;
		}
		return position++;
	});
	inserted = false;
	for (const p of parts) {
		if (remove.has(p.index)) {
			if (!inserted) {
				revised.push(marker);
				inserted = true;
			}
			continue;
		}
		const original = fallback.get(p.index);
		const wire =
			original === undefined
				? p.wire
				: { ...p.wire, id: "msg_pi_" + positions[original.index] + original.suffix };
		if (original !== undefined) remaining += weigh(wire) - p.weight;
		revised.push(wire);
	}
	const outgoing = { ...payload, [field]: revised };
	const final = frames(outgoing, route.api, count, budget);
	checkPairs(final.parts);
	if (final.total !== remaining || final.total > limit)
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
	return { payload: outgoing, tokens: final.total, cut };
}
