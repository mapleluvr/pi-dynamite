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

/** Inspect protocol fields only (never user text or nested tool arguments).
 * Chat and Messages share plain text turns. Require a named template even
 * when one field looks conclusive: projection already used that template. */
export function mismatch(api: string, template: string, payload: unknown) {
	if (api === template && isTemplate(api)) return;
	const fields = record(payload) ? ["input", "messages", "contents"].filter(k => k in payload) : [];
	const field = fields.length === 1 ? fields[0] : undefined;
	const rows = record(payload) && field ? payload[field] : undefined;
	const hint = (observed?: Template) =>
		(validApi(api) ? api : "Custom API") + ": request does not match " + (isTemplate(template) ? template : "a known template") +
		(field ? " (observed " + field + "[])" : " (missing or conflicting history fields)") +
		". Check /ctx-protocol" + (observed && observed !== template ? " " + observed : " <template>") +
		" (global) or select a compatible route via /model.";
	if (!Array.isArray(rows) || !rows.length || !rows.every(record)) return hint();
	if (field === "input") {
		if (template !== "openai-responses" && template !== "openai-codex-responses") return hint("openai-responses");
		for (const row of rows) {
			if (row.type == null || row.type === "message") {
				if (!["assistant", "system", "developer", "user"].includes(String(row.role)) ||
					!(typeof row.content === "string" || Array.isArray(row.content)) || "tool_calls" in row) return hint();
				if (Array.isArray(row.content) && row.content.some(p => !record(p) ||
					!["input_text", "output_text", "input_image", "input_file", "refusal"].includes(String(p.type)))) return hint();
			} else if (!["reasoning", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output",
				"item_reference", "compaction"].includes(String(row.type))) return hint();
		}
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
