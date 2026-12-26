import { protocol } from "./protocol.ts";
import { carrierHeader, toolHeader, type CarrierSlot, type MessageLike, type ToolSlot } from "./entries.ts";
import type { ProjectionOutcome } from "./projection.ts";
import type { Snapshot } from "./snapshot.ts";
import { digest } from "./journal.ts";
import type { FeedbackModel } from "./feedback.ts";

/** Pi 1.10 transcript adapters. Only bind existing provider items; never
 * manufacture calls or alter an ID in the saved Session. */
// Pi's extension loader aliases pi-ai subpaths to its extension view. Keep
// these two wire conventions local and test against pi-ai's actual converters.
export const sanitizeSurrogates = (text: string) => text.replace(/[\uD800-\uDFFF]/gu, "");

// Pi 1.10 Chat Completions uses the first eight base36 characters of
// the two unsigned cyrb hash lanes for foreign IDs longer than 40.
function chatSuffix(text: string) {
	let a = 0xdeadbeef,
		b = 0x41c6ce57;
	for (let i = 0; i < text.length; ++i) {
		const unit = text.charCodeAt(i);
		a = Math.imul(unit ^ a, 0x9e3779b1);
		b = Math.imul(unit ^ b, 0x5f356495);
	}
	const mix = (x: number, y: number) =>
		Math.imul(x ^ (x >>> 16), 0x85ebca6b) ^ Math.imul(y ^ (y >>> 13), 0xc2b2ae35);
	const low = mix(a, b),
		high = mix(b, low);
	return ((high >>> 0).toString(36) + (low >>> 0).toString(36)).slice(0, 8);
}
export type Item = Record<string, unknown>;
export type Part = {
	wire: Item;
	weight: number;
	index: number;
	address?: { row: number; slot: ToolSlot; api: string } | { slot: CarrierSlot; api: string };
};
export const object = (v: unknown): v is Item => !!v && typeof v === "object" && !Array.isArray(v);
export const responses = (api: string) => api === "openai-responses" || api === "openai-codex-responses";
export const google = "google-generative-ai";
export const anthropic = "anthropic-messages";
export const chat = "openai-completions";
export function historyField(api: string) {
	if (responses(api)) return "input";
	if (api === google) return "contents";
	if (api === chat || api === anthropic) return "messages";
}
const list = (v: unknown): Item[] => (Array.isArray(v) ? v.filter(object) : []);
const content = (m: Item) => list(m.parts ?? m.content);
const trimID = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "_");
const same = (m: MessageLike, r: FeedbackModel) =>
	m.api === r.api && m.model === r.model && m.provider === r.provider;
export function hasGoogleId(id: string) {
	const major = /gemini(?:-live)?-(\d+)/i.exec(id)?.[1];
	return id.startsWith("claude-") || id.startsWith("gpt-oss-") || Number(major) >= 3;
}
// The target renderer rewrites foreign IDs only. A pipe may be an item
// separator, part of a normalized string, or part of a hashed ID.
function wireId(id: string, route: FeedbackModel, native: boolean): string | undefined {
	if (protocol(route) === google && !hasGoogleId(route.model)) return undefined;
	if (responses(protocol(route))) {
		const head = id.split("|")[0];
		if (native) return head;
		const part = ["openai", "opencode", "openai-codex"].includes(route.provider) ? head : id;
		return trimID(part).slice(0, 64).replace(/_+$/, "");
	}
	if (native) return id;
	if (protocol(route) !== chat) return trimID(id).slice(0, 64);
	const i = id.indexOf("|");
	if (i < 0) return route.provider === "openai" ? id.slice(0, 40) : id;
	const call = trimID(id.slice(0, i)),
		item = trimID(id.slice(i + 1));
	const combined = item ? call + "_" + item : call;
	if (combined.length <= 40) return combined;
	const hash = chatSuffix(id);
	return call.slice(0, 40 - hash.length - 1) + "_" + hash;
}
type Call = { id: unknown; name: unknown; args?: unknown; custom?: unknown; kind?: unknown };
type Receipt = { id: unknown; name?: unknown; value: unknown; kind?: unknown };
function calls(m: Item, api: string): Call[] {
	if (responses(api))
		return ["function_call", "custom_tool_call"].includes(String(m.type))
			? [{ id: m.call_id, name: m.name, args: m.arguments, custom: m.input, kind: m.type }]
			: [];
	if (api === chat)
		return list(m.tool_calls).map((c) => ({
			id: c.id,
			name: object(c.function) ? c.function.name : object(c.custom) ? c.custom.name : undefined,
			args: object(c.function) ? c.function.arguments : undefined,
			custom: object(c.custom) ? c.custom.input : undefined,
		}));
	if (api === anthropic)
		return content(m)
			.filter((c) => c.type === "tool_use")
			.map((c) => ({ id: c.id, name: c.name, args: c.input }));
	return content(m).flatMap((p) =>
		object(p.functionCall)
			? [{ id: p.functionCall.id, name: p.functionCall.name, args: p.functionCall.args }]
			: [],
	);
}
function receipts(m: Item, api: string): Receipt[] {
	if (responses(api))
		return ["function_call_output", "custom_tool_call_output"].includes(String(m.type))
			? [{ id: m.call_id, value: m.output, kind: String(m.type).slice(0, -7) }]
			: [];
	if (api === chat) return m.role === "tool" ? [{ id: m.tool_call_id, value: m.content, name: m.name }] : [];
	if (api === anthropic)
		return content(m)
			.filter((c) => c.type === "tool_result")
			.map((c) => ({ id: c.tool_use_id, value: c.content }));
	return content(m).flatMap((p) => {
		const c = p.functionResponse;
		return object(c) && object(c.response)
			? [{ id: c.id, name: c.name, value: c.response.output ?? c.response.error }]
			: [];
	});
}
const host = (m: Item) =>
	m.role === "system" ||
	m.role === "developer" ||
	["configuration_update", "tool_search_call", "tool_search_output"].includes(String(m.type));

/** A conversion can collapse two distinct IDs. Detect ambiguity even without a cut.
 * Older Gemini routes omit IDs; never infer receipt order from equal tool names. */
export function checkPairs(parts: Part[], route: FeedbackModel, source?: ProjectionOutcome) {
	const anonymous = protocol(route) === google && !hasGoogleId(route.model);
	const pending = new Map<string, Call>();
	let serial = 0,
		returned = 0;
	for (const { wire: m } of parts) {
		if (host(m)) continue;
		const cs = calls(m, protocol(route)),
			rs = receipts(m, protocol(route));
		if (cs.length && pending.size && (!responses(protocol(route)) || returned)) throw Error("Interrupted call group");
		for (const c of cs) {
			const key = anonymous ? String(serial++) : c.id;
			if (typeof key !== "string" || !key || pending.has(key) || (anonymous && c.id !== undefined))
				throw Error("Invalid or colliding call identity");
			pending.set(key, c);
		}
		for (const receipt of rs) {
			const key = anonymous ? String(returned) : receipt.id;
			const c = typeof key === "string" ? pending.get(key) : undefined;
			if (
				!c ||
				c.kind !== receipt.kind ||
				(receipt.name !== undefined && receipt.name !== c.name) ||
				(anonymous && receipt.id !== undefined)
			)
				throw Error("Unpaired tool result");
			pending.delete(key as string);
			returned++;
		}
		if (!pending.size) serial = returned = 0;
		else if (!cs.length && !rs.length) {
			// A Responses assistant may emit reasoning or visible text *after*
			// a call. No new input is allowed before its receipts.
			const trailer =
				responses(protocol(route)) &&
				!returned &&
				(m.type === "reasoning" || (m.type === "message" && m.role === "assistant"));
			if (!trailer && !(anonymous && returned && imageTurn(m, google))) throw Error("Interrupted tool pair");
		}
	}
	if (pending.size) throw Error("Missing paired tool result");
	if (anonymous && source) {
		let ids: string[] = [];
		for (const m of source.messages) {
			if (m.role === "assistant")
				ids = Array.isArray(m.content)
					? m.content.filter((b) => b.type === "toolCall").map((b) => b.id ?? "")
					: [];
			else if (m.role === "toolResult" && ids.shift() !== m.toolCallId)
				throw Error("Ambiguous result order on a route without tool call IDs");
		}
	}
}
type Group = { ids: string[]; parts: Part[]; fixed: boolean; positions: number };
function verifyCall(c: Call | undefined, part: Item, id: string | undefined, route: FeedbackModel) {
	const name = String(c?.name),
		source = String(part.name);
	if (
		!c ||
		typeof c.name !== "string" ||
		c.id !== id ||
		(name !== source && !(protocol(route) === anthropic && name.toLowerCase() === source.toLowerCase()))
	)
		throw Error("Call mapping mismatch");
	if (c.args === undefined && c.custom === undefined) throw Error("Missing tool argument mapping");
	if (c.args !== undefined) {
		let args;
		try {
			args = typeof c.args === "string" ? JSON.parse(c.args) : c.args;
		} catch {
			throw Error("Invalid tool argument encoding");
		}
		if (digest(args) !== digest(part.arguments ?? {})) throw Error("Tool argument mapping mismatch");
	}
	if (c.custom !== undefined && (!object(part.arguments) || !Object.values(part.arguments).includes(c.custom)))
		throw Error("Custom call argument mapping mismatch");
}
function resultText(v: unknown) {
	return typeof v === "string"
		? v
		: list(v)
				.filter((p) => typeof p.text === "string")
				.map((p) => p.text)
				.join("\n");
}
// Pi may collapse consecutive unsupported images to one text placeholder.
// Keep the full text sequence: finding the original as a substring would
// let a new task ride inside an old receipt and disappear with its Step.
function textWithPlaceholder(parts: Item[], label: string) {
	const texts: string[] = [];
	for (const p of parts) {
		if (p.type === "image") {
			if (texts.at(-1) !== label) texts.push(label);
		} else if (p.type === "text") texts.push(String(p.text));
	}
	return sanitizeSurrogates(texts.join("\n"));
}
function verifyReceipt(m: MessageLike, r: Receipt, id: string | undefined, api: string) {
	if (r.id !== id) throw Error("Tool result mapping mismatch");
	const parts = list(m.content),
		images = parts.some((p) => p.type === "image");
	const text = resultText(parts);
	const expected =
		api === anthropic || text.trim()
			? text
			: images && !responses(api)
				? "(see attached image)"
				: api === google || images
					? ""
					: "(no tool output)";
	const actual = resultText(r.value);
	if (sanitizeSurrogates(expected) === actual) return;
	if (images) {
		if (actual === textWithPlaceholder(parts, "(tool image omitted: model does not support images)")) return;
		if (
			api === anthropic &&
			m.isError &&
			actual === textWithPlaceholder(parts, "(image attached after the tool results)")
		)
			return;
	}
	throw Error("Tool receipt mapping mismatch");
}
function verifyUser(msg: MessageLike, wire: Item, api: string) {
	const parts = list(msg.content);
	const original =
		typeof msg.content === "string"
			? msg.content
			: resultText(
					parts.filter(
						(p) =>
							p.type === "text" && (api === anthropic ? String(p.text).trim() : api !== chat || p.text !== ""),
					),
				);
	const actual = resultText(wire.parts ?? wire.content);
	if (sanitizeSurrogates(original) === actual) return;
	if (
		parts.some((p) => p.type === "image") &&
		textWithPlaceholder(parts, "(image omitted: model does not support images)") === actual
	)
		return;
	throw Error("User input mapping mismatch");
}
const isBridge = (m?: Item) =>
	m?.role === "assistant" && m.content === "I have processed the tool results." && !m.tool_calls;
function imageTurn(m: Item | undefined, api: string) {
	if (m?.role !== "user") return false;
	const [caption, ...media] = content(m);
	return (
		media.length > 0 &&
		caption?.text === (api === chat ? "Attached image(s) from tool result:" : "Tool result image:") &&
		media.every((p) => (api === chat ? p.type === "image_url" : object(p.inlineData)))
	);
}

/** Pi discards all foreign carriers. Identify the first call in each
 * migrated step still in Google's active turn, using the same ID and
 * argument checks as History Cut. Receipt rows and image captions are
 * continuations, not new instructions. Return positions, never edit inputs. */
export function migratedCalls(rows: unknown[], projected: ProjectionOutcome, route: FeedbackModel) {
	const steps = projected.messages.filter(m =>
		m.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted" &&
		Array.isArray(m.content) && m.content.some(b => b.type === "toolCall"));
	const active = rows.reduce<number>((last, row, i) => object(row) && row.role === "user" && !imageTurn(row, google) &&
		content(row).some(p => typeof p.text === "string" && p.text.trim()) ? i : last, -1);
	const patches = new Map<number, number>();
	let group = 0;
	for (const [i, row] of rows.entries()) {
		if (!object(row) || row.role !== "model" || !Array.isArray(row.parts)) continue;
		const at = row.parts.findIndex(p => object(p) && object(p.functionCall));
		if (at < 0) continue;
		const step = steps[group++];
		if (i < active || !step?.api || !step.provider || !step.model || same(step, route) ||
			!Array.isArray(step.content) || row.parts.some(p => object(p) && p.thoughtSignature)) continue;
		const declared = step.content.filter(p => p.type === "toolCall");
		const rendered = calls(row, google);
		if (declared.length !== rendered.length) throw Error("Migrated tool call count mismatch");
		for (const [n, b] of declared.entries()) {
			if (!b.id) throw Error("Missing source call ID");
			verifyCall(rendered[n], b, wireId(b.id, route, false), route);
		}
		patches.set(i, at);
	}
	if (patches.size && group !== steps.length) throw Error("Migrated call group mismatch");
	return patches;
}

type Fallback = Map<number, { position: number; suffix: string }>;
function bindAssistant(msg: MessageLike, route: FeedbackModel, pop: () => Part, fallback: Fallback) {
	const api = protocol(route),
		native = same(msg, route),
		blocks = list(msg.content);
	const pending = new Map<string, { id: string | undefined; name: string }>();
	const declared = blocks.filter((b) => b.type === "toolCall");
	const call = (c: Call | undefined, b: Item) => {
		if (!b.id || typeof b.id !== "string" || pending.has(b.id)) throw Error("Ambiguous source call");
		const id = wireId(b.id, route, native);
		verifyCall(c, b, id, route);
		pending.set(b.id, { id, name: String(b.name) });
	};
	if (responses(api)) {
		let textIndex = 0;
		for (const b of blocks) {
			if (b.type === "thinking" && (!native || !b.thinkingSignature)) continue;
			const p = pop(),
				m = p.wire;
			if (b.type === "thinking") {
				let item;
				try {
					item = JSON.parse(String(b.thinkingSignature));
				} catch {
					throw Error("Invalid thinking signature");
				}
				if (m.type !== "reasoning" || digest(item) !== digest(m)) throw Error("Thinking signature mismatch");
			} else if (b.type === "text") {
				if (
					m.type !== "message" ||
					m.role !== "assistant" ||
					resultText(m.content) !== sanitizeSurrogates(String(b.text))
				)
					throw Error("Assistant wire mismatch");
				const suffix = textIndex ? "_" + textIndex : "";
				if (!native || !b.textSignature) {
					const match = /^msg_pi_(\d+)(_\d+)?$/.exec(String(m.id));
					if (!match || (match[2] ?? "") !== suffix) throw Error("Unknown assistant position mapping");
					fallback.set(p.index, { position: Number(match[1]), suffix });
				}
				textIndex++;
			} else if (b.type === "toolCall") call(calls(m, api)[0], b);
			else throw Error("Unknown assistant part");
		}
	} else {
		const visible =
			declared.length ||
			blocks.some(
				(p) =>
					(p.type === "text" && (String(p.text).trim() || (api === google && native && p.textSignature))) ||
					(native && p.type === "thinking" && (p.thinkingSignature || p.thinking)),
			);
		if (!visible) return pending;
		const w = pop().wire;
		if (w.role !== (api === google ? "model" : "assistant")) throw Error("Assistant wire mismatch");
		const rendered = calls(w, api);
		if (rendered.length !== declared.length) throw Error("Tool call mapping mismatch");
		declared.forEach((b, n) => call(rendered[n], b));
	}

	return pending;
}

// A user carrier may also contain Anthropic's caption and images for a
// failed tool. Never attach an unrelated user instruction to a removable Step.
function verifyExtras(carrier: Item, api: string, expected: { caption: string; count: number }[]) {
	if (api === google) {
		if (content(carrier).some((p) => !object(p.functionResponse) || p.text !== undefined))
			throw Error("Unexpected user input in tool receipt");
	} else if (api === anthropic) {
		const items = content(carrier);
		const first = items.findIndex((b) => b.type !== "tool_result");
		if (first < 0) return;
		let i = first;
		for (const entry of expected) {
			if (items[i++]?.text !== entry.caption) throw Error("Error image caption mismatch");
			for (let j = 0; j < entry.count; j++) if (items[i++]?.type !== "image") throw Error("Missing error image");
		}
		if (i !== items.length) throw Error("Unexpected user input in tool receipt");
	}
}

function bindResults(
	projected: ProjectionOutcome,
	snapshot: Snapshot,
	api: string,
	i: number,
	pending: ReturnType<typeof bindAssistant>,
	group: Group,
	own: (ids: string[]) => void,
	pop: () => Part,
	peek: () => Item | undefined,
) {
	const step = snapshot.stepByEntry.get(projected.owners[i][0]);
	const hasCalls = pending.size > 0;
	let hasImages = false;
	while (pending.size) {
		const carrier = pop(),
			rows = receipts(carrier.wire, api);
		if (!rows.length) throw Error("Missing paired receipt");
		const extras: { caption: string; count: number }[] = [];
		for (const [position, row] of rows.entries()) {
			const next = projected.messages[i + 1];
			if (next?.role === "toolResult") {
				const id = next.toolCallId,
					origin = id && pending.get(id);
				if (!id || !origin || origin.name !== next.toolName) throw Error("Unbound tool result");
				const owners = projected.owners[++i];
				if (!owners.length || owners.some((k) => snapshot.stepByEntry.get(k) !== step))
					throw Error("Receipt crosses Step boundary");
				own(owners);
				verifyReceipt(next, row, origin.id, api);
				const slot = projected.toolSlots.get(owners[0]);
				if (slot && slot.addresses) carrier.address = { row: position, slot, api };
				const count = list(next.content).filter((b) => b.type === "image").length;
				hasImages ||= count > 0;
				if (count && next.isError)
					extras.push({
						caption: "Images from the error result of tool call " + origin.id + " (" + origin.name + "):",
						count,
					});
				pending.delete(id);
			} else {
				const [id, origin] = pending.entries().next().value!;
				if (row.id !== origin.id || resultText(row.value) !== "No result provided")
					throw Error("Unbound synthetic result");
				pending.delete(id);
				group.positions++;
			}
		}
		verifyExtras(carrier.wire, api, extras);
		if (hasImages && api === google && imageTurn(peek(), api)) pop();
	}
	if (api === chat && hasCalls) {
		if (isBridge(peek())) pop();
		if (hasImages && imageTurn(peek(), api)) {
			pop();
			if (isBridge(peek())) pop();
		}
	}
	return i;
}

/** Remove only generated addresses in a verified carrier. Never search the
 * evidence for a matching substring or edit the original SDK payload. */
export function cutReceipt({ wire, address }: Part, removed: ReadonlySet<string>): Item {
	if (!address) return wire;
	const header = (cut?: ReadonlySet<string>) => "row" in address
		? toolHeader(address.slot, address.slot.hint, cut)
		: carrierHeader(address.slot, cut);
	const before = header(), after = header(removed);
	if (before === after) return wire;
	const replace = (value: unknown) => {
		if (typeof value !== "string" || !value.startsWith(before)) throw Error("Carrier header mismatch");
		return after + value.slice(before.length);
	};
	const rewrite = (value: unknown) => {
		if (!Array.isArray(value)) return replace(value);
		const parts = value.slice();
		const index = parts.findIndex(p => object(p) && typeof p.text === "string");
		if (index < 0) throw Error("Missing carrier text");
		parts[index] = { ...parts[index], text: replace(parts[index].text) };
		return parts;
	};
	const { api } = address;
	if (!("row" in address)) {
		const key = api === google ? "parts" : "content";
		return { ...wire, [key]: rewrite(wire[key]) };
	}
	if (responses(api)) return { ...wire, output: rewrite(wire.output) };
	if (api === chat) return { ...wire, content: rewrite(wire.content) };
	const blocks = content(wire).slice();
	const row = address.row, receipt = blocks[row];
	if (api === google) {
		const fn = receipt.functionResponse;
		if (!object(fn) || !object(fn.response)) throw Error("Missing function response");
		const key = fn.response.output == null ? "error" : "output";
		const response = { ...fn.response, [key]: rewrite(fn.response[key]) };
		blocks[row] = { ...receipt, functionResponse: { ...fn, response } };
		return { ...wire, parts: blocks };
	}
	blocks[row] = { ...receipt, content: rewrite(receipt.content) };
	return { ...wire, content: blocks };
}

// Only an exact historical effort marker belongs to its assistant.
// Preserve the trailing active level and all system text and declarations.
function priorEffort(part: Part, api: string, level: string) {
	const m = part.wire;
	if (api === anthropic)
		return (
			m.role === "system" &&
			Array.isArray(m.content) &&
			m.content.length === 0 &&
			object(m.output_config) &&
			m.output_config.effort === level &&
			Object.keys(m.output_config).length === 1 &&
			Object.keys(m).length === 3
		);
	return (
		m.type === "configuration_update" &&
		object(m.reasoning) &&
		m.reasoning.effort === level &&
		Object.keys(m.reasoning).length === 1 &&
		Object.keys(m).length === 2
	);
}

// Codex encodes the first effort at request level, then only transitions.
// After a cut the first surviving assistant can have a different baseline.
// Re-emit only verified transitions and keep the requested final level.
export function codexEfforts(payload: Item, parts: Part[], levels: Map<number, string>, removed: Set<number>) {
	const updates = parts.filter((p) => p.wire.type === "configuration_update");
	const before = new Map<number, Item>();
	const skip = new Set<number>();
	if (!updates.length) return { before, skip, reasoning: payload.reasoning };
	const source = payload.reasoning;
	if (!object(source) || typeof source.effort !== "string") throw Error("Missing Codex effort baseline");
	let active = source.effort,
		baseline: string | undefined,
		retained: string | undefined;
	function emit(index: number, level: string) {
		if (baseline === undefined) baseline = level;
		else if (retained !== level)
			before.set(index, { type: "configuration_update", reasoning: { effort: level } });
		retained = level;
	}
	for (const p of parts) {
		if (p.wire.type === "configuration_update") {
			const level = object(p.wire.reasoning) ? p.wire.reasoning.effort : undefined;
			if (
				typeof level !== "string" ||
				!priorEffort(p, "openai-codex-responses", level) ||
				(p.index !== parts.length - 1 && levels.get(p.index + 1) !== level)
			)
				throw Error("Unbound Codex effort change");
			active = level;
			skip.add(p.index);
		}
		const level = levels.get(p.index);
		if (level === undefined) continue;
		if (level !== active) throw Error("Codex effort mismatch");
		if (!removed.has(p.index)) emit(p.index, level);
	}
	emit(parts.length, active);
	return { before, skip, reasoning: { ...source, effort: baseline } };
}

/** Every output carrier has one Step owner. Multiple parallel receipts may
 * share a carrier. Pi-inserted placeholders count for Responses positions,
 * but have no independent source ID. All host instructions remain fixed. */
export function groups(
	parts: Part[],
	projected: ProjectionOutcome,
	snapshot: Snapshot,
	route: FeedbackModel,
	marker: string,
) {
	const body = parts.filter((p) => !host(p.wire)),
		api = protocol(route);
	const units: Group[] = [];
	const levels = new Map<number, string>();
	const fallback = new Map<number, { position: number; suffix: string }>();
	let at = 0,
		old: Part | undefined;
	const peek = (): Item | undefined => body[at]?.wire;
	const take = (g: Group) => {
		const p = body[at++];
		if (!p) throw Error("Incomplete wire mapping");
		g.parts.push(p);
		return p;
	};
	const user = snapshot.visible
		.slice()
		.reverse()
		.find((e) => e.messages.some((m) => m.role === "user"))?.entryId;
	const source = projected.messages;
	for (let i = 0; i < source.length; i++) {
		const msg = source[i],
			ids = projected.owners[i];
		if (
			(msg.role === "assistant" && ["aborted", "error"].includes(msg.stopReason ?? "")) ||
			(msg.role === "bashExecution" && msg.excludeFromContext)
		)
			continue;
		if (!ids.length) {
			const p = body[at++];
			if (
				old ||
				!snapshot.state.cut ||
				p?.wire.role !== "user" ||
				resultText(p.wire.parts ?? p.wire.content) !== marker
			)
				throw Error("Unbound host message; cannot cut");
			old = p;
			continue;
		}
		const step = snapshot.stepByEntry.get(ids[0]);
		let g = units.at(-1);
		if (!g || step === undefined || snapshot.stepByEntry.get(g.ids.at(-1)!) !== step) {
			g = { ids: [], parts: [], fixed: false, positions: 0 };
			units.push(g);
		}
		const own = (owners: string[]) => {
			g!.ids.push(...owners);
			g!.positions++;
			g!.fixed ||= owners.some(
				(id) => snapshot.state.notes?.delivered.has(id) || id === user || snapshot.protectedIds.has(id) || snapshot.boundaryIds.has(id),
			);
		};
		own(ids);
		if (msg.role !== "assistant") {
			if (msg.role === "toolResult") throw Error("Unbound result mapping");
			const part = take(g);
			const w = part.wire;
			if (w.role !== "user" || receipts(w, api).length) throw Error("Host boundary mismatch");
			if (msg.role === "user") verifyUser(msg, w, api);
			else g.fixed = true;
			const carrierSlot = projected.carrierSlots.get(ids[0]);
			if (carrierSlot) part.address = { slot: carrierSlot, api };
			continue;
		}

		const start = body[at]?.index,
			priorSize = g.parts.length;
		const pop = () => take(g!);
		const pending = bindAssistant(msg, route, pop, fallback);
		const level = (msg as { providerThinkingLevel?: unknown }).providerThinkingLevel;
		if (start !== undefined && g.parts.length > priorSize && typeof level === "string") {
			if (api === "openai-codex-responses" && same(msg, route)) levels.set(start, level);
			else if (
				start > 0 &&
				(api === anthropic || api === "openai-responses") &&
				priorEffort(parts[start - 1], api, level)
			) {
				g.parts.splice(priorSize, 0, parts[start - 1]);
			}
		}
		if (g.parts.length === priorSize) g.positions--;
		i = bindResults(projected, snapshot, api, i, pending, g, own, pop, peek);
	}
	if (at !== body.length) throw Error("Unknown wire additions; inspect the final request before cutting");
	return { units, old, fallback, levels };
}
