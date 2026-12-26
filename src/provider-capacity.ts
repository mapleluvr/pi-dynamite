import { protocol, wireScope, type ProtocolRoute } from "./protocol.ts";
import { digest } from "./journal.ts";
import { chat, object } from "./transcript.ts";
import type { Route } from "./admission.ts";
import type { MessageLike } from "./entries.ts";
import type { Admission, StoreRecord } from "./store.ts";

export type OutputFit = { fingerprint: string; field: string; value: number };
export type Refusal = { input?: number; window?: number; fit?: OutputFit };

export function attemptFor(route: Route, payload: unknown, retry: boolean) {
	if (!object(payload) || (protocol(route) !== "openai-responses" && protocol(route) !== chat)) return;
	const fields = ["max_completion_tokens", "max_tokens", "max_output_tokens"].filter(k => payload[k] !== undefined);
	const field = fields.length === 1 && (fields[0] === "max_output_tokens") === (protocol(route) === "openai-responses")
		? fields[0] : undefined;
	const output = field ? payload[field] : undefined;
	return {
		route, field, output, retry, payload,
		fingerprint: digest([route, payload]),
		statuses: [] as number[],
	};
}

type Attempt = NonNullable<ReturnType<typeof attemptFor>>;
const joint = /^(?:This model's |The model's )?maximum context length is (\d+) tokens?\. However, you requested (\d+) tokens? \((\d+) in the messages?, (\d+) in the completion\)(?:\.|\. Please reduce .*)?$/i;
const inputOnly = /^input length \((\d+)\) exceeds (?:the )?model's maximum context length \((\d+)\)/i;

// One HTTP rejection with no output, not a string found in arbitrary assistant
// text, a failed stream, a multi-attempt transport or a historical error.
export function confirmedRefusal(attempt: Attempt, message: MessageLike & { errorMessage?: string }): Refusal | undefined {
	const { route, statuses, output, field } = attempt;
	const [status] = statuses;
	if (statuses.length !== 1 || (status !== 400 && status !== 422) ||
		message.role !== "assistant" || message.stopReason !== "error" || message.provider !== route.provider ||
		typeof message.errorMessage !== "string" ||
		message.model !== route.model || message.api !== route.api ||
		!Array.isArray(message.content) || message.content.length ||
		!object(message.usage) || message.usage.totalTokens !== 0 || message.usage.output !== 0 ||
		message.usage.input !== 0 || message.usage.cacheRead !== 0 || message.usage.cacheWrite !== 0) return;

	// Pi formats Chat as "400: {…}" and Responses as "<provider> API error (400): {…}".
	const body = message.errorMessage?.match(/^(?:[^\r\n]* API error \((400|422)\)|(400|422)): (\{.*\})$/s);
	if (!body || Number(body[1] ?? body[2]) !== status) return;
	let parsed;
	try {
		parsed = JSON.parse(body[3]);
	} catch { return; }
	const error = parsed?.error ?? parsed;
	if (error?.code !== "context_length_exceeded" || error.type !== "invalid_request_error" ||
		typeof error.message !== "string") return;
	// A later hook may have mutated the object we saw. Do not use its
	// numbers or replay permission if we can no longer bind that request.
	if (digest([route, attempt.payload]) !== attempt.fingerprint) return;
	const match = joint.exec(error.message.trim());
	if (!match) {
		const values = inputOnly.exec(error.message)?.slice(1).map(Number);
		if (values?.every(Number.isSafeInteger) && values[0] > values[1] && values[1] > 0)
			return { input: values[0], window: values[1] };
		return {};
	}
	const [window, total, input, requested] = match.slice(1).map(Number);
	if (![window, total, input, requested].every(Number.isSafeInteger) ||
		window <= 0 || input <= 0 || requested !== output || input + requested !== total || total <= window) return {};
	// Exact joint budget from the reject. Never use this as an input cap on
	// another request, or force a nearly empty answer to make a request fit.
	const available = window - input;
	const fit = field && !attempt.retry && available >= 4096
		? { fingerprint: attempt.fingerprint, field, value: available }
		: undefined;
	return { input, window, fit };
}

// Diagnostics only. Raw counters on successful requests can include
// readings excluded by the occupancy meter. Keep refusals separate.
export function capacityReport(
	records: readonly StoreRecord[], branch: ReadonlySet<string>, route: string, endpoint?: string, model?: ProtocolRoute,
) {
	const scope = digest(wireScope(endpoint, model));
	let last: Admission | undefined;
	let refusal: Admission | undefined;
	let largest = 0;
	for (const row of records) {
		if (row.type !== "admission" || row.route !== route || row.endpointHash !== scope ||
			(row.atHostEntryId && !branch.has(row.atHostEntryId))) continue;
		last = row;
		if (row.outcome === "sent" && row.reportedInput) largest = Math.max(largest, row.reportedInput);
		if (row.outcome === "rejected") refusal = row;
	}
	if (!last) return [];
	const lines = [
		`last request (${last.outcome}): estimated input ~${last.tokens} · reported input ${last.reportedInput ?? "n/a"} · output limit ${last.outputLimit ?? "unspecified"}`,
	];
	if (largest) lines.push(`raw provider usage: largest reported input ${largest} on successful requests on this branch`);
	if (refusal) lines.push(
		`last refusal: reported input ${refusal.reportedInput ?? "n/a"} · reported window ${refusal.reportedWindow ?? "n/a"} · requested output ${refusal.outputLimit ?? "unspecified"}`,
	);
	return lines;
}
