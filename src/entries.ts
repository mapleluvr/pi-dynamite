/**
 * pi-dynamite never mutates Pi session storage. This module interprets the
 * shapes provided by `SessionEntry` and `AgentMessage` and supplies pure helpers
 * used by the projection engine.
 *
 * Pi's context conversion rebuilds executable message roles such as
 * `bashExecution` and `compactionSummary` from their dedicated fields rather
 * than arbitrary `content`, so markers must be written to each role's rendered
 * field. Pi also defines turn starts beyond user messages; the role sets below
 * mirror those runtime semantics.
 *
 * Must stay free of Pi runtime imports so unit tests can run under plain Node.
 */

import { sourceProtocol } from "./protocol.ts";
import { GOOGLE_DUMMY, releaseReasoning } from "./google-reasoning.ts";

export type ToolCallArgumentsLike = Record<string, unknown>;

export type MessagePart = {
	type?: string;
	text?: string;
	id?: string;
	name?: string;
	arguments?: ToolCallArgumentsLike;
	data?: string;
	thinking?: string;
	thoughtSignature?: string;
	thinkingSignature?: string;
	redacted?: boolean;
	textSignature?: string;
	namespace?: string;
};

/** Minimal structural view of an AgentMessage. */
export type MessageLike = {
	role: string;
	content?: string | MessagePart[];
	usage?: unknown;
	diagnostics?: unknown;
	provider?: string;
	api?: string;
	model?: string;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	stopReason?: string;
	rawStopReason?: string;
	timestamp?: number;
	command?: string;
	output?: string;
	exitCode?: number;
	cancelled?: boolean;
	truncated?: boolean;
	fullOutputPath?: string;
	excludeFromContext?: boolean;
	summary?: string;
	customType?: string;
	display?: boolean;
	details?: unknown;
};

/** Minimal structural view of a SessionEntry. */
export type EntryLike = {
	type: string;
	id: string;
	parentId?: string | null;
	timestamp?: string;
	message?: MessageLike;
};

/** Roles the host counts as a turn start. */
const TURN_START_ROLES = new Set([
	"user",
	"bashExecution",
	"custom",
	"branchSummary",
	"compactionSummary",
]);

function isTurnStartMessage(message: MessageLike): boolean {
	return TURN_START_ROLES.has(message.role);
}

/** Host `isTurnStartEntry`: a compaction entry never starts a turn. */
export function isTurnStartEntry(
	entry: EntryLike,
	messages: readonly MessageLike[],
): boolean {
	if (entry.type === "compaction") return false;
	return messages.some(isTurnStartMessage);
}

/**
 * Host `isCutPointMessage` (`compaction.ts` `findValidCutPoints`): any message
 * except a tool result may open a step. Cutting here is what keeps an assistant
 * tool call together with the results it asked for.
 */
function isStepStartMessage(message: MessageLike): boolean {
	return message.role === "assistant" || isTurnStartMessage(message);
}

/**
 * Step boundary: the smallest compressible unit.
 *
 * One agentic step is an assistant response plus the tool results it requested,
 * so a window may end inside a turn but never between a tool call and its
 * result. "Number of turns" is a separate, user-facing count (`isTurnStartEntry`)
 * used for reporting only.
 */
export function isStepStartEntry(
	entry: EntryLike,
	messages: readonly MessageLike[],
): boolean {
	if (entry.type === "compaction") return false;
	return messages.some(isStepStartMessage);
}

/**
 * Pi-written summaries that live in the trajectory: `/tree` navigation
 * summaries (`branch_summary` entries) and compaction entries (for example,
 * legacy entries from another writer).
 *
 * pi-dynamite treats them as **opaque boundaries** (docs/ctx-runtime-model.md
 * §2): never numbered, never compressed, never reduced, and a compression
 * window never crosses one. They are the only material in the request that no
 * pi-dynamite record may claim, because another writer already summarized it.
 */
const BOUNDARY_ROLES = new Set(["branchSummary", "compactionSummary"]);

function isBoundaryMessage(message: MessageLike): boolean {
	return BOUNDARY_ROLES.has(message.role);
}

export function isBoundaryEntry(
	entry: EntryLike,
	messages: readonly MessageLike[],
): boolean {
	if (entry.type === "compaction" || entry.type === "branch_summary")
		return true;
	return messages.some(isBoundaryMessage);
}

/** Pi drops these messages after context hooks and before provider conversion. */
export function isExcludedFromContextEntry(
	messages: readonly MessageLike[],
): boolean {
	return messages.some(
		(message) =>
			message.role === "bashExecution" && message.excludeFromContext === true,
	);
}

/** Parts of a message, normalizing string content to a single text part. */
function partsOf(message: MessageLike): MessagePart[] {
	const content = message.content;
	if (typeof content === "string") return [{ type: "text", text: content }];
	if (Array.isArray(content)) return content;
	return [];
}

/** Text of a text part, or undefined when the part is not textual. */
function textOfPart(part: MessagePart): string | undefined {
	return part.type === "text" && typeof part.text === "string"
		? part.text
		: undefined;
}

/** Index of the first text part, or -1 when the message has no text part. */
function firstTextIndex(parts: MessagePart[]): number {
	return parts.findIndex((part) => textOfPart(part) !== undefined);
}

/** All text parts of a message, joined. */
function messageText(message: MessageLike): string {
	const texts: string[] = [];
	for (const part of partsOf(message)) {
		const text = textOfPart(part);
		if (text !== undefined) texts.push(text);
	}
	return texts.join("\n");
}

/** First text of a message, or "" when it has none. */
function firstText(message: MessageLike): string {
	const parts = partsOf(message);
	const at = firstTextIndex(parts);
	return at < 0 ? "" : (textOfPart(parts[at]) ?? "");
}

function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameJsonValue(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) return true;
	if (typeof left !== typeof right || left === null || right === null)
		return false;
	if (Array.isArray(left) || Array.isArray(right)) {
		if (!Array.isArray(left) || !Array.isArray(right)) return false;
		return (
			left.length === right.length &&
			left.every((value, index) => sameJsonValue(value, right[index]))
		);
	}
	if (!isObjectRecord(left) || !isObjectRecord(right)) return false;
	const leftKeys = Object.keys(left);
	const rightKeys = Object.keys(right);
	if (leftKeys.length !== rightKeys.length) return false;
	return leftKeys.every(
		(key) =>
			Object.prototype.hasOwnProperty.call(right, key) &&
			sameJsonValue(left[key], right[key]),
	);
}


/** Host `bashExecutionToText`, so markers land where the provider looks. */
function bashExecutionText(message: MessageLike): string {
	let text = `Ran \`${str(message.command)}\`\n`;
	const output = str(message.output);
	if (output) text += `\`\`\`\n${output}\n\`\`\``;
	else text += "(no output)";
	if (message.cancelled) text += "\n\n(command cancelled)";
	else if (typeof message.exitCode === "number" && message.exitCode !== 0) {
		text += `\n\nCommand exited with code ${message.exitCode}`;
	}
	if (message.truncated && str(message.fullOutputPath)) {
		text += `\n\n[Output truncated. Full output: ${str(message.fullOutputPath)}]`;
	}
	return text;
}

/** Text the provider actually sees for this message. */
export function visibleText(message: MessageLike): string {
	switch (message.role) {
		case "bashExecution":
			return bashExecutionText(message);
		case "branchSummary":
		case "compactionSummary":
			return str(message.summary);
		default:
			return messageText(message);
	}
}

/**
 * The field a marker has to be written into to reach the provider. Equal to the
 * text the provider renders for every role dynamite tags.
 */
export function markedText(message: MessageLike): string {
	switch (message.role) {
		case "bashExecution":
			return str(message.command);
		case "branchSummary":
		case "compactionSummary":
			return str(message.summary);
		default:
			return firstText(message);
	}
}

/** A phase belongs to the original Pi message, even when switching providers. */
function finalText(api: string, part: MessagePart): boolean {
	const responses = api === "openai-responses" || api === "openai-codex-responses";
	const signature = part.textSignature;
	if (typeof signature === "string" && signature.startsWith("{")) {
		try {
			const parsed = JSON.parse(signature);
			if (parsed.v === 1 && typeof parsed.id === "string") return parsed.phase === "final_answer";
		} catch {
			// Opaque signatures on other APIs do not identify a Responses phase.
		}
	}
	return !responses;
}

function isJson(text: string): boolean {
	try {
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
}

/** Protect recognizable data payloads and code fences, including unfinished examples. */
function acceptsTail(body: string): boolean {
	const s = body.trim();
	if (!s || /^\[#\d+\]$/.test(s) || /^(?:#!|<\?xml\b|<!doctype\b)/i.test(s)) return false;
	if (/^<[\w:.-]+(?:\s[^>]*)?\/?>[\s\S]*>$/.test(s)) return false;
	if (/^(?:diff --git |\*\*\* Begin Patch|---[^\n]*\n\+\+\+ )/.test(s)) return false;
	if (/^(?:[\[{"\d-]|(?:true|false|null)$)/.test(s) && isJson(s)) return false;
	if (s.includes("\n")) {
		const lines = s.split(/\r?\n/).filter(line => line.trim());
		if (/^[\[{]/.test(s) && lines.every(isJson)) return false;
		// Document headers, simple mapping/assignment files, and delimited rows.
		if (/^---\r?\n/.test(s) || /^\[[\w.-]+\]\r?\n/.test(s)) return false;
		if (lines.every(line => /^\s*[\w.-]+\s*(?::\s|=)/.test(line))) return false;
		for (const delimiter of [",", "\t"]) {
			const fields = lines[0].split(delimiter).length;
			if (fields > 1 && lines.every(line => line.split(delimiter).length === fields)) return false;
		}
	}
	if (!s.includes("~~~") && !s.includes("```")) return true;
	let fence = "";
	for (const line of body.split(/\r?\n/)) {
		const run = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (!run) continue;
		if (!fence) fence = run[1];
		else if (run[1].startsWith(fence) && !run[2].trim()) fence = "";
	}
	return !fence && !/^(?:`{3,}|~{3,})/.test(s);
}

/** Identify eligible final prose and a possible legacy self-tag without rewriting it. */
export function assistantSlot(message: MessageLike, api = sourceProtocol(message.api)) {
	const parts = partsOf(message);
	const last = parts.at(-1);
	if (!last || last.type !== "text" || !last.text || parts.some(p => p.type === "toolCall")) return;
	if (!finalText(api, last)) return;
	const slot = /(\r?\n\r?\n)\[#(\d+)\]([ \t]*(?:\r?\n)*)$/.exec(last.text);
	const body = slot ? last.text.slice(0, slot.index) : last.text;
	if (!acceptsTail(body)) return;
	// A data payload or an open fence can span several text parts.
	const earlier = parts.slice(0, -1).filter(p => p.type === "text" && finalText(api, p));
	if (earlier.length && !acceptsTail(earlier.map(p => p.text).join("") + body)) return;
	return { text: last.text, selfTag: slot?.[2] };
}

export type ProseAddress = {
	source: string;
	ordinal: number;
	wrong?: string;
	pseudoNote?: boolean;
};
export type ToolSlot = {
	index: number;
	ordinal: number;
	source: MessageLike;
	call?: string;
	addresses?: ProseAddress[];
	/** Final feedback for an addressed receipt, needed if a wire cut retires its source. */
	hint?: string;
};
export type CarrierSlot = {
	ordinal: number;
	addresses: ProseAddress[];
};

// A self-tag plus a known historical header is a signal, never authority to
// change a reply. Exclude fenced examples and require the full branch-local ID.
const echoedNote = /(?:^|\r?\n\r?\n)\[#\d+\][ \t]*(?:\r?\n)?\[(Write:[\da-f-]{36}) v\d+ · Agent note · [^\]\r\n]+\]\r?\n/;

export function hasPseudoNoteTail(text: string, known?: ReadonlySet<string>): boolean {
	if (!known?.size || !text.includes(" · Agent note · ")) return false;
	const match = echoedNote.exec(text);
	return !!match && known.has(match[1]) && acceptsTail(text.slice(0, match.index));
}

function addressHint(addresses: readonly ProseAddress[], cut?: ReadonlySet<string>) {
	const live = cut ? addresses.filter((a) => !cut.has(a.source)) : addresses;
	if (!live.length) return "";
	const tags = live.map((a) => "#" + a.ordinal).join(",");
	const details: string[] = [];
	for (const a of live) {
		if (a.wrong) {
			const bad = a.wrong.length <= 16 ? "#" + a.wrong : "self-tag";
			details.push(`trailing ${bad} is stale${live.length > 1 ? " in #" + a.ordinal : ""}`);
		}
		if (a.pseudoNote) details.push(`possible note echo in #${a.ordinal}; treat as prose`);
	}
	return `[prev assistant: ${tags}${details.length ? "; " + details.join("; ") : ""}] `;
}

/** Carrier header for non-toolResult messages carrying preceding prose assistant addresses. */
export function carrierHeader(slot: CarrierSlot, cut?: ReadonlySet<string>) {
	return "[#" + slot.ordinal + "] " + addressHint(slot.addresses, cut);
}

/** Frozen feedback and live addresses share one header, outside the evidence. */
export function toolHeader(slot: ToolSlot, hint?: string, cut?: ReadonlySet<string>) {
	const suffix = slot.addresses?.length ? addressHint(slot.addresses, cut) : "";
	return "[#" + slot.ordinal + "] " + (hint ? hint + " " : "") + suffix;
}

/** Prefixes the visible text with `marker`, in the field that role renders from. */
export function tagVisibleText(
	message: MessageLike,
	marker: string,
): MessageLike {
	switch (message.role) {
		case "bashExecution":
			return { ...message, command: `${marker}${str(message.command)}` };
		case "branchSummary":
		case "compactionSummary":
			return { ...message, summary: `${marker}${str(message.summary)}` };
		default: {
			const parts = partsOf(message);
			const at = firstTextIndex(parts);
			if (at < 0)
				return { ...message, content: [{ type: "text", text: marker }, ...parts] };
			const next = [...parts];
			next[at] = { ...parts[at], text: `${marker}${textOfPart(parts[at]) ?? ""}` };
			return { ...message, content: next };
		}
	}
}

/**
 * Budgeted native-JSON prefix reduction.
 *
 * This is a tested primitive, NOT part of the request path: pi-dynamite never
 * rewrites a tool call's `arguments` (`blankVisibleText` keeps them verbatim,
 * because a truncated path, URL, or `edit` span would turn a reduced historical
 * call into a different action). The helper exists for callers that need to
 * shrink a native JSON payload under a serialized-character budget while keeping
 * the result valid JSON, and its behavior is pinned by tests/reduction.test.mjs.
 */
/** Maximum serialized size of a reduced native-JSON payload. */
export const REDUCED_TOOL_CALL_ARGUMENT_MAX_CHARS = 512;
const TOOL_CALL_TRUNCATION_MARKER = "...[dynamite-truncated]";
/**
 * Smallest budget that can hold one truncated string field: the marker plus
 * JSON quoting plus a short prefix and key, so a retained element still carries
 * a readable payload instead of only its small scalar fields.
 */
const MIN_REDUCED_VALUE_CHARS = 2 + TOOL_CALL_TRUNCATION_MARKER.length + 16;

function serializedLength(value: unknown): number | undefined {
	try {
		const serialized = JSON.stringify(value);
		return typeof serialized === "string" ? serialized.length : undefined;
	} catch {
		return undefined;
	}
}

/** Returns the longest valid string prefix that fits the remaining budget. */
function reduceString(value: string, budget: number): string | undefined {
	if ((serializedLength(value) ?? Number.POSITIVE_INFINITY) <= budget)
		return value;
	if ((serializedLength(TOOL_CALL_TRUNCATION_MARKER) ?? Infinity) > budget)
		return undefined;

	let low = 0;
	let high = value.length;
	let best = TOOL_CALL_TRUNCATION_MARKER;
	while (low <= high) {
		const middle = Math.floor((low + high) / 2);
		const candidate = `${value.slice(0, middle)}${TOOL_CALL_TRUNCATION_MARKER}`;
		if ((serializedLength(candidate) ?? Infinity) <= budget) {
			best = candidate;
			low = middle + 1;
		} else {
			high = middle - 1;
		}
	}
	return best;
}

type NativeJsonValue =
	| null
	| boolean
	| number
	| string
	| NativeJsonValue[]
	| NativeJsonObject;
type NativeJsonObject = { [key: string]: NativeJsonValue };

function isNativeJsonValue(
	value: unknown,
	seen: Set<object> = new Set(),
): value is NativeJsonValue {
	if (value === null) return true;
	if (typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (typeof value !== "object") return false;
	// A cycle cannot be represented as native JSON; fail closed.
	if (seen.has(value)) return false;
	seen.add(value);
	const children = Array.isArray(value) ? value : Object.values(value);
	return children.every((child) => isNativeJsonValue(child, seen));
}

function isNativeJsonObject(value: unknown): value is NativeJsonObject {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		isNativeJsonValue(value)
	);
}

/**
 * Recursively reduces one JSON value while consuming one shared budget.
 *
 * The result always stays valid JSON: strings are cut at a character boundary
 * and nested containers keep their shape. A value that cannot fit is reported as
 * `undefined` so its parent can retry with a larger share or drop it.
 */
function reduceJsonValue(
	value: unknown,
	budget: number,
): NativeJsonValue | undefined {
	if (budget < 2) return undefined;
	const fullLength = serializedLength(value);
	if (isNativeJsonValue(value) && fullLength !== undefined && fullLength <= budget)
		return value;
	if (typeof value === "string") return reduceString(value, budget);
	if (value === null || typeof value === "boolean" || typeof value === "number")
		return fullLength !== undefined && fullLength <= budget ? value : undefined;

	if (Array.isArray(value)) {
		const result: NativeJsonValue[] = [];
		let used = 2;
		// Option 2: keep fewer elements, but every kept element still carries a
		// real (truncated) payload. The element count is bounded up front so an
		// element cannot be emptied out by its own share.
		const count = Math.max(
			1,
			Math.min(
				value.length,
				Math.floor((budget - 2) / (MIN_REDUCED_VALUE_CHARS + 1)),
			),
		);
		for (let index = 0; index < count; index += 1) {
			const separator = result.length > 0 ? 1 : 0;
			const available = budget - used - separator;
			if (available < 2) break;
			const remaining = count - index;
			const share = Math.max(
				Math.min(available, MIN_REDUCED_VALUE_CHARS),
				Math.floor(available / remaining),
			);
			const reduced = reduceJsonValue(value[index], share);
			const length = serializedLength(reduced);
			if (reduced === undefined || length === undefined) break;
			if (used + separator + length > budget) break;
			result.push(reduced);
			used += separator + length;
		}
		return result;
	}

	if (isNativeJsonObject(value)) {
		const result: NativeJsonObject = {};
		let used = 2;
		const keys = Object.keys(value);
		// Option 2: strings are reduced first, so a tight element budget still
		// keeps a truncated payload; other fields then fill the remaining room.
		const ordered = [
			...keys.filter((key) => typeof value[key] === "string"),
			...keys.filter((key) => typeof value[key] !== "string"),
		];
		for (const key of ordered) {
			const keyLength = serializedLength(key);
			if (keyLength === undefined) continue;
			const separator = Object.keys(result).length > 0 ? 1 : 0;
			const available = budget - used - separator - keyLength - 1;
			if (available < 2) continue;
			const reduced = reduceJsonValue(value[key], available);
			const valueLength = serializedLength(reduced);
			if (reduced === undefined || valueLength === undefined) continue;
			if (used + separator + keyLength + 1 + valueLength > budget) continue;
			// JSON permits __proto__ as an ordinary own key.
			Object.defineProperty(result, key, {
				value: reduced, enumerable: true, writable: true, configurable: true,
			});
			used += separator + keyLength + 1 + valueLength;
		}
		return result;
	}

	return undefined;
}

/**
 * Reduces Pi-native JSON arguments without ever slicing their serialized form.
 * Arrays, nested objects, and every retained string consume one shared budget,
 * and every retained element keeps a truncated string rather than only its small
 * scalar fields. Not used on the request path (see the note above).
 */
export function reduceToolCallArguments(
	value: ToolCallArgumentsLike,
	maxChars = REDUCED_TOOL_CALL_ARGUMENT_MAX_CHARS,
): ToolCallArgumentsLike {
	const reduced = reduceJsonValue(value, Math.max(0, Math.floor(maxChars)));
	return isNativeJsonObject(reduced) ? reduced : value;
}
/** Keep native tool pairs. A spent prose-only reply becomes a history marker. */
export function blankVisibleText(
	message: MessageLike,
	marker: string,
	api = sourceProtocol(message.api),
): MessageLike {
	switch (message.role) {
		case "bashExecution":
			return {
				...message,
				command: marker,
				output: "",
				cancelled: false,
				truncated: false,
				exitCode: 0,
			};
		case "branchSummary":
		case "compactionSummary":
			return { ...message, summary: marker };
		case "assistant": {
			// An assistant message keeps its tool calls so the following tool results
			// still pair with them. The call identity and arguments are executable
			// input, not recallable payload: reducing arguments here would rewrite a
			// live call into a different one (truncated paths, URLs, edit spans).
			// Payload reduction belongs to the surrounding trajectory, never inside a
			// tool call.
			const toolCalls = partsOf(releaseReasoning(message, api))
				.filter((part) => part.type === "toolCall")
				.map((part) => {
					const reduced = { ...part };
					if (api !== "google-generative-ai" || part.thoughtSignature !== GOOGLE_DUMMY)
						delete reduced.thoughtSignature;
					return reduced;
				});
			// A native call is already a valid Assistant turn. A text placeholder
			// alongside it teaches the model to say the placeholder itself.
			if (toolCalls.length) return { ...message, content: toolCalls };
			return { role: "user", timestamp: message.timestamp, content: [{ type: "text", text: marker }] };
		}
		default:
			return { ...message, content: [{ type: "text", text: marker }] };
	}
}

/**
 * 1-based ordinal per host entry id, taken from file order (stable across
 * requests). Boundary summaries and bookkeeping entries do not consume ordinals;
 * `[#N]` remains contiguous across the material the model can target.
 */
export function ordinalMap(
	entries: readonly EntryLike[],
	produces: (entry: EntryLike) => boolean,
): Map<string, number> {
	const map = new Map<string, number>();
	let ordinal = 0;
	for (const entry of entries) {
		if (!produces(entry)) continue;
		ordinal += 1;
		map.set(entry.id, ordinal);
	}
	return map;
}

/** Ancestor set of `leafId` (inclusive), walking `parentId` through `byId`. */
export function ancestorIds(
	byId: ReadonlyMap<string, EntryLike>,
	leafId: string | null,
): Set<string> {
	const ids = new Set<string>();
	let current = leafId;
	while (current) {
		if (ids.has(current)) break;
		ids.add(current);
		current = (byId.get(current)?.parentId as string | null | undefined) ?? null;
	}
	return ids;
}

/**
 * Loose equality used to align the incoming request messages with the messages
 * derived from session entries. The host hands the hook a fresh clone, so this
 * is the only alignment signal: it must cover every field the provider renders
 * from, not just text parts.
 */
export function sameMessage(a: MessageLike, b: MessageLike): boolean {
	if (a === b) return true;
	if (a.role !== b.role) return false;

	if (a.role === "bashExecution") {
		return str(a.command) === str(b.command) && str(a.output) === str(b.output);
	}
	if (a.role === "branchSummary" || a.role === "compactionSummary") {
		return str(a.summary) === str(b.summary);
	}
	if (a.role === "toolResult") {
		if (a.toolCallId !== b.toolCallId || a.toolName !== b.toolName || a.isError !== b.isError) return false;
	}
	if (a.role === "assistant" && a.stopReason !== b.stopReason) return false;

	const aParts = partsOf(a);
	const bParts = partsOf(b);
	if (aParts.length !== bParts.length) return false;
	for (let i = 0; i < aParts.length; i += 1) {
		const left = aParts[i];
		const right = bParts[i];
		if ((left.type ?? "") !== (right.type ?? "")) return false;
		if (left.type === "text" && (left.text ?? "") !== (right.text ?? ""))
			return false;
		if (
			left.type === "toolCall" &&
			(left.id !== right.id ||
				left.name !== right.name ||
				left.namespace !== right.namespace ||
				!sameJsonValue(left.arguments, right.arguments))
		)
			return false;
	}
	return true;
}
