/** A template determines wire syntax only. Never substitute it for the API in
 * the model, transcript, native signature checks, or token profile keys. */
export const templates = [
	"openai-responses", "openai-codex-responses", "openai-completions",
	"anthropic-messages", "google-generative-ai",
] as const;
export type Template = typeof templates[number];
export type Overrides = Readonly<Record<string, Template>>;
export type ProtocolRoute = { api: string; protocol?: Template };
export function isTemplate(value: unknown): value is Template {
	return typeof value === "string" && templates.some(id => value === id);
}
export function validApi(api: string) {
	return /^[a-z0-9][a-z0-9._:/+-]{0,159}$/i.test(api);
}

function infer(api: string): Template | undefined {
	const tokens = new Set(api.toLowerCase().split(/[^a-z0-9]+/));
	const matches: Template[] = [];
	if (tokens.has("responses")) matches.push(tokens.has("codex") ? "openai-codex-responses" : "openai-responses");
	if (tokens.has("completions")) matches.push("openai-completions");
	if (tokens.has("messages") || tokens.has("anthropic")) matches.push("anthropic-messages");
	if (/(?:^|[^a-z0-9])(?:generative[-_.:/+]ai|generate[-_.:/+]?content)(?:$|[^a-z0-9])/i.test(api))
		matches.push("google-generative-ai");
	return matches.length === 1 ? matches[0] : undefined;
}

export function resolveProtocol(api: string, overrides?: Overrides) {
	if (overrides && Object.hasOwn(overrides, api)) return { template: overrides[api], source: "User override" };
	if (isTemplate(api)) return { template: api, source: "Native" };
	if (api === "oai-responses-ws") return { template: "openai-responses" as const, source: "Built-in" };
	const template = validApi(api) ? infer(api) : undefined;
	return { template, source: template ? "Auto" : "Unknown" };
}

export function protocolLabel(api: string, overrides?: Overrides) {
	const { template, source } = resolveProtocol(api, overrides);
	return (validApi(api) ? api : "Custom API") + " → " + (template ?? "unresolved") + " · " + source + " · Global";
}

export function bindProtocol<T extends ProtocolRoute>(route: T, overrides?: Overrides): T & ProtocolRoute {
	const { template } = resolveProtocol(route.api, overrides);
	if (template === route.api && !route.protocol) return route;
	return { ...route, protocol: template };
}

export function protocol(route: ProtocolRoute): string {
	return route.protocol ?? sourceProtocol(route.api);
}

export function sourceProtocol(api?: string, overrides?: Overrides): string {
	if (!api) return "";
	if (!overrides && isTemplate(api)) return api;
	return resolveProtocol(api, overrides).template ?? api;
}

// Keep existing native receipts readable. Changing a dialect invalidates wire
// observations even though the original route identity remains unchanged.
export function wireScope(endpoint: string | undefined, route?: ProtocolRoute) {
	return route && protocol(route) !== route.api ? [endpoint ?? "", protocol(route)] : endpoint ?? "";
}

function record(v: unknown): v is Record<string, unknown> {
	return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Pi emits these in the input stream, separately from Assistant tool calls.
 * Keep admission and the transcript's fixed host rows on the same vocabulary. */
export function responsesControl(type: unknown) {
	switch (type) {
		case "additional_tools":
		case "tool_search_call":
		case "tool_search_output":
		case "configuration_update":
			return type;
	}
}

function nonempty(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function declarations(tools: unknown) {
	return Array.isArray(tools) && tools.length > 0 && tools.every(tool =>
		record(tool) && nonempty(tool.name) && (tool.type === "function" || tool.type === "custom"));
}

// Scope the extension to the client-generated records Pi actually sends.
// A search is an adjacent pair, never a substitute for a model tool receipt.
function controlIssue(type: NonNullable<ReturnType<typeof responsesControl>>, rows: Record<string, unknown>[], i: number) {
	const row = rows[i];
	if ("content" in row || "output" in row || "tool_calls" in row) return "unexpected message fields";
	if (type === "additional_tools") {
		if (row.role !== "developer" || !declarations(row.tools)) return "expected developer tool declarations";
		return;
	}
	if ("role" in row) return "unexpected message role";
	if (type === "configuration_update") {
		if (!record(row.reasoning) || !nonempty(row.reasoning.effort)) return "missing reasoning.effort";
		return;
	}
	if (row.execution !== "client" || row.status !== "completed" || !nonempty(row.call_id))
		return "expected a completed client search with a call_id";
	if (type === "tool_search_call") {
		if (!record(row.arguments)) return "missing search arguments";
		if (rows[i + 1]?.type !== "tool_search_output") return "missing adjacent tool_search_output";
	} else {
		if (rows[i - 1]?.type !== "tool_search_call" || rows[i - 1].call_id !== row.call_id)
			return "no matching adjacent tool_search_call";
		if (!declarations(row.tools)) return "expected tool declarations";
	}
}

function typeLabel(type: unknown) {
	return typeof type === "string" && /^[a-z][a-z0-9_]{0,47}$/.test(type) ? type : "(invalid)";
}

/** Inspect protocol fields only (never user text or nested tool arguments).
 * Chat and Messages share plain text turns. Require a named template even
 * when one field looks conclusive: projection already used that template. */
export function mismatch(api: string, template: string, payload: unknown) {
	if (api === template && isTemplate(api)) return;
	const fields = record(payload) ? ["input", "messages", "contents"].filter(k => k in payload) : [];
	const field = fields.length === 1 ? fields[0] : undefined;
	const rows = record(payload) && field ? payload[field] : undefined;
	const hint = (observed?: Template, detail?: string) =>
		(validApi(api) ? api : "Custom API") + ": request does not match " + (isTemplate(template) ? template : "a known template") +
		(field ? " (observed " + field + "[])" : " (missing or conflicting history fields)") +
		(detail ? ". " + detail : "") +
		". Check /ctx-protocol" + (observed && observed !== template ? " " + observed : " <template>") +
		" (global) or select a compatible route via /model.";
	if (!Array.isArray(rows) || !rows.length || !rows.every(record)) return hint();
	if (field === "input") {
		if (template !== "openai-responses" && template !== "openai-codex-responses") return hint("openai-responses");
		let hasHistory = false;
		for (const [i, row] of rows.entries()) {
			const control = responsesControl(row.type);
			if (control) {
				const issue = controlIssue(control, rows, i);
				if (issue) return hint(undefined, `Invalid input[${i}] (${control}): ${issue}`);
				continue;
			}
			hasHistory = true;
			if (row.type == null || row.type === "message") {
				if (typeof row.role !== "string" || !["assistant", "system", "developer", "user"].includes(row.role) ||
					!(typeof row.content === "string" || Array.isArray(row.content)) || "tool_calls" in row)
					return hint(undefined, `Invalid message at input[${i}]`);
				if (Array.isArray(row.content)) {
					for (const [j, part] of row.content.entries()) {
						const type = record(part) ? part.type : undefined;
						if (typeof type !== "string" || !["input_text", "output_text", "input_image", "input_file", "refusal"].includes(type))
							return hint(undefined, `Unsupported input[${i}].content[${j}].type: ${typeLabel(type)}`);
					}
				}
			} else if (typeof row.type !== "string" || !["reasoning", "function_call", "function_call_output",
				"custom_tool_call", "custom_tool_call_output", "item_reference", "compaction"].includes(row.type)) {
				return hint(undefined, `Unsupported input[${i}].type: ${typeLabel(row.type)}`);
			}
		}
		if (!hasHistory) return hint(undefined, "Expected full history, received only control items");
	} else if (field === "contents") {
		if (template !== "google-generative-ai") return hint("google-generative-ai");
		if (!rows.every(row => (row.role === "user" || row.role === "model") && Array.isArray(row.parts))) return hint();
	} else {
		let chat = false, messages = false;
		if (record(payload) && Array.isArray(payload.tools)) for (const tool of payload.tools) {
			if (!record(tool)) return hint();
			if (tool.type === "function" && record(tool.function)) chat = true;
			if ("input_schema" in tool) messages = true;
		}
		for (const row of rows) {
			if (!["user", "assistant", "tool", "system", "developer"].includes(String(row.role))) return hint();
			if ((row.role !== "assistant" && row.role !== "user") || "tool_calls" in row || "tool_call_id" in row) chat = true;
			if (Array.isArray(row.content)) {
				for (const part of row.content) {
					if (!record(part)) return hint();
					if (["tool_use", "tool_result", "thinking", "redacted_thinking", "image"].includes(String(part.type))) messages = true;
					if (["image_url", "input_audio"].includes(String(part.type))) chat = true;
				}
			} else if (typeof row.content !== "string" && !Array.isArray(row.tool_calls)) return hint();
		}
		if (chat && messages) return hint();
		if ((template !== "openai-completions" && template !== "anthropic-messages") ||
			chat && template !== "openai-completions" || messages && template !== "anthropic-messages")
			return hint(chat ? "openai-completions" : messages ? "anthropic-messages" : undefined);
	}
}
