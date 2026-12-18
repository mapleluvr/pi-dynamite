/**
 * Model-side reduce tool. Pi registers it with a TypeBox schema; its execution
 * logic remains host-independent so it can be tested under plain Node.
 */

import type { HostView, DynamiteRuntime } from "./runtime.ts";
import { REDUCE_GUIDANCE } from "./vendor/step-feedback.js";
import { reductionText } from "./reduction.ts";
import { parseTags } from "./tags.ts";

export const CTX_REDUCE_TOOL_NAME = "ctx_reduce";

export type ReduceToolParams = { tags: string; reason?: string };

export type ToolTextResult = {
	content: { type: "text"; text: string }[];
	details: undefined;
};

export const CTX_REDUCE_PARAMETERS = {
	type: "object",
	properties: {
		tags: {
			type: "string",
			description:
				'Comma-separated targets: messages (#12,15-17), finished summaries (Compaction:2), applied Write IDs, or just spent reasoning from a signed native Gemini or opt-in GPT Selective tool step (Reasoning:12, using the assistant number; keeps prose, calls and results).',
		},
		reason: {
			type: "string",
			description: "Optional decision for these marks. Searchable when queued; use ctx_write for a handoff.",
		},
	},
	required: ["tags"],
	additionalProperties: false,
} as const;

export const CTX_REDUCE_DESCRIPTION =
	"Queue messages, applied Write IDs or Compaction:N blocks for removal. If results are marked, mark the assistant too only when the entire step is spent. On native Gemini 3/4 or GPT with Selective replay enabled, use Reasoning:N for spent reasoning alone on signed tool step #N. " + REDUCE_GUIDANCE;

export type ReduceToolDeps = {
	runtime: DynamiteRuntime;
	/** Resolves the host view for the running tool call. */
	view: (ctx: unknown) => HostView;
};

export function createReduceTool(deps: ReduceToolDeps) {
	return {
		name: CTX_REDUCE_TOOL_NAME,
		label: "Context reduce",
		description: CTX_REDUCE_DESCRIPTION,
		promptSnippet:
			"ctx_reduce — batch spent tags alongside work; protected tags wait",
		parameters: CTX_REDUCE_PARAMETERS,
		execute: async (
			_toolCallId: string,
			params: ReduceToolParams,
			_signal?: unknown,
			_onUpdate?: unknown,
			ctx?: unknown,
		): Promise<ToolTextResult> => {
			const parsed = parseTags(params?.tags ?? "");
			if (parsed.targets.length === 0) {
				throw new Error(
					`No usable tags in "${params?.tags ?? ""}". Use #N for raw messages (ranges like 3-5) an applied Write ID, Compaction:N for a compaction block, Reasoning:N for signed Gemini or GPT Selective calls.`,
				);
			}

			const result = deps.runtime.reduce(parsed.targets, "model", deps.view(ctx), params.reason);
			return { content: [{ type: "text", text: reductionText(result, parsed.invalid) }], details: undefined };
		},
	};
}
