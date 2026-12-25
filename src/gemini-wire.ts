/** Match replayed Gemini steps using the actual Pi transport. Only inspect
 * protocol-owned fields; a tool's arguments can contain identical keys. */
import { sourceProtocol } from "./protocol.ts";
import type { MessageLike } from "./entries.ts";
import { GOOGLE_DUMMY, googleSignature } from "./google-reasoning.ts";
import { digest } from "./journal.ts";
import { anthropic, chat, google, historyField, object, responses, sanitizeSurrogates, type Item } from "./transcript.ts";

const blocks = (value: unknown) => Array.isArray(value) ? value.filter(object) : [];

function encrypted(item: unknown) {
	return object(item) && item.type === "reasoning" && typeof item.encrypted_content === "string" &&
		item.encrypted_content.length > 0;
}

// One output counter can cover several opaque items. Compare the complete
// ordered set before using that step as a witness for image learning.
export function geminiSignature(m: MessageLike, api = sourceProtocol(m.api)) {
	// Chat field names such as "reasoning_content" are not signatures.
	if (!Array.isArray(m.content) || api === chat) return;
	const keys: unknown[] = [];
	for (const p of m.content) {
		if (api === google) {
			const sig = googleSignature(p);
			if (sig === GOOGLE_DUMMY) return;
			if (sig) keys.push(sig);
			continue;
		}
		if (p.type !== "thinking" || typeof p.thinkingSignature !== "string" || !p.thinkingSignature.trim()) continue;
		if (api === anthropic) keys.push([p.thinkingSignature, p.redacted ? null : sanitizeSurrogates(p.thinking ?? "")]);
		if (responses(api)) {
			try {
				const item = JSON.parse(p.thinkingSignature);
				if (encrypted(item)) keys.push(item);
			} catch { return; }
		}
	}
	return keys.length ? keys : undefined;
}

// Pi moves a cache breakpoint on append and may wrap plain text to hold
// it. Compare the underlying blocks, leaving the transmitted body untouched.
function comparable(row: Item) {
	if (!Array.isArray(row.content)) return row;
	const content = row.content.map(p => {
		if (!object(p) || !("cache_control" in p)) return p;
		const { cache_control, ...rest } = p;
		return rest;
	});
	const only = content.length === 1 && content[0];
	const plain = object(only) && only.type === "text" && typeof only.text === "string" && Object.keys(only).length === 2;
	return { ...row, content: plain ? only.text : content };
}

export function geminiHistory(api: string, payload: unknown) {
	const field = historyField(api);
	const rows = field && object(payload) ? payload[field] : undefined;
	if (!Array.isArray(rows) || !rows.every(object)) return [];
	return api === anthropic || api === chat ? rows.map(comparable) : rows;
}

export function signedAppend(api: string, rows: Item[], signature?: unknown[]) {
	const keys: unknown[] = [];
	let images = 0;
	for (const row of rows) {
		if (api === google) {
			for (const p of blocks(row.parts)) {
				if (row.role === "model" && p.thoughtSignature) keys.push(p.thoughtSignature);
				if (p.inlineData) images++;
				if (object(p.functionResponse)) images += blocks(p.functionResponse.parts).filter(b => b.inlineData).length;
			}
		} else if (api === anthropic) {
			for (const p of blocks(row.content)) {
				if (row.role === "assistant") {
					if (p.type === "thinking" && p.signature) keys.push([p.signature, p.thinking]);
					if (p.type === "redacted_thinking") keys.push([p.data, null]);
				}
				if (p.type === "image") images++;
				if (p.type === "tool_result") images += blocks(p.content).filter(b => b.type === "image").length;
			}
		} else if (responses(api)) {
			if (encrypted(row)) keys.push(row);
			images += blocks(row.content ?? row.output).filter(p => p.type === "input_image").length;
		}
	}
	return { carried: !!signature && !(api === google && keys.includes(GOOGLE_DUMMY)) &&
		digest(keys) === digest(signature), images };
}
