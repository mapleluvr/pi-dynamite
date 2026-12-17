/**
 * `/dynamite` panel description.
 *
 * The panel is a list of categories, each holding a list of settings. This
 * module owns which settings exist, which values they accept, how a value is
 * collected, and how a change lands in the config file. Rendering lives in the
 * host TUI (src/tui-panel.ts) or in the host dialog, so this stays host-free and
 * testable.
 */

import type { DynamiteConfig } from "./config.ts";
import { MAX_TRIGGER_PERCENTAGE, workingTargetLabel } from "./queue.ts";
import { MIN_PROTECTED_STEPS } from "./protected-tail.ts";

/** How the host collects a value for a row. */
export type PanelRowKind =
	/** Cyclable preset values collected through the host's select dialog. */
	| "choice"
	/** One model from the session registry, collected through a searchable list. */
	| "model"
	/** An ordered model list, collected through a searchable multi-select. */
	| "model-list"
	/** A profile-wide threshold chosen and confirmed in one operation. */
	| "target"
	/** Jump to a related workbench page. */
	| "link"
	/** Read-only runtime state; show help on selection. */
	| "readonly"
	/** Runs a side effect (flush, reduce prompt, reset). */
	| "action";

export type PanelRow = {
	id: string;
	label: string;
	description: string;
	currentValue: string;
	kind: PanelRowKind;
	/** Cyclable values; a row without them needs a submenu (model choice). */
	values?: string[];
	page?: string;
	field?: string;
};

export type PanelCategory = {
	id: string;
	label: string;
	rows: PanelRow[];
};

export const PANEL_PERCENTAGES = ["50", "55", "60", "65", "70", "75", "80"];
export const PANEL_ABSOLUTE_TOKENS = [
	"100000",
	"150000",
	"200000",
	"250000",
	"300000",
	"500000",
];
export const PANEL_STEPS = ["2", "3", "5", "10", "15", "20"];
export const PANEL_TAIL_TOKENS = [
	"5000",
	"10000",
	"20000",
	"30000",
	"50000",
	"100000",
];
export const PANEL_WINDOW_TOKENS = ["5000", "10000", "20000", "40000", "60000"];
export const PANEL_MAX_WINDOW_TOKENS = [
	"30000",
	"60000",
	"100000",
	"150000",
	"200000",
];
export const PANEL_QUEUE_TOKENS = ["10000", "20000", "30000", "50000"];
/** Assistant steps of already-covered context sent before the target. */
export const PANEL_CONTEXT_STEPS = ["0", "2", "4", "6", "8", "12"];
/** Provider output cap; 0 keeps the model/provider default. */
export const PANEL_OUTPUT_TOKENS = ["0", "8000", "16000", "32000", "64000"];
/** Number of calls allowed for each model, including its first call. */
export const PANEL_COMPRESSION_ATTEMPTS = ["1", "2", "3", "4", "5"];
/** Configured fallback models are entered as a comma-separated provider/model list. */
export const COMPRESSION_FALLBACK_MODELS_ROW_ID = "compressionFallbackModels";
export const COMPRESSION_SESSION_FALLBACK_ROW_ID = "compressionFallbackToSessionModel";
export const COMPRESSION_ATTEMPTS_ROW_ID = "compressionAttemptsPerModel";

/** Shown in place of a configured model; picking it clears the override. */
export const SESSION_MODEL_CHOICE = "(session model)";

export const SESSION_THINKING_CHOICE = "(session level)";
export const COMPRESSION_THINKING_ROW_ID = "compressionThinkingLevel";
export const PANEL_THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

export const COMPRESSION_MODEL_ROW_ID = "compressionModel";

/** The model fields the selectors read. Pi's `Model` is structurally wider. */
export type ModelLike = { provider: string; id: string };

/**
 * Model registry surface the selectors are allowed to read. Deliberately only
 * `getAvailable`: `getAll()` also lists models whose provider has no configured
 * credentials, and offering those would let a user pick a compressor that
 * cannot authenticate.
 */
export type AvailableModelsSource = {
	getAvailable: () => readonly ModelLike[];
};

/**
 * Sorted `provider/model` references offered by the model selectors, deduped
 * and stripped of entries that cannot form a reference.
 */
export function modelReferences(source: AvailableModelsSource): string[] {
	const seen = new Set<string>();
	const references: string[] = [];
	for (const model of source.getAvailable()) {
		const provider = typeof model?.provider === "string" ? model.provider : "";
		const id = typeof model?.id === "string" ? model.id : "";
		if (!provider || !id) continue;
		const reference = `${provider}/${id}`;
		if (seen.has(reference)) continue;
		seen.add(reference);
		references.push(reference);
	}
	return references.sort((left, right) => left.localeCompare(right));
}

/**
 * Values offered by the compressor-model selector: the session-model sentinel,
 * every model from a provider with configured credentials, and the currently
 * configured model even when it is no longer available (so an existing setting
 * never silently disappears from the list).
 */
export function compressorModelChoices(
	source: AvailableModelsSource,
	current: string | undefined,
): string[] {
	const values = [SESSION_MODEL_CHOICE, ...modelReferences(source)];
	// An empty `current` is not a model: inserting it would add a blank row.
	if (current && current !== SESSION_MODEL_CHOICE && !values.includes(current))
		values.splice(1, 0, current);
	return values;
}

export function workingTargetRow(config: DynamiteConfig): PanelRow {
	return {
		id: "workingTarget",
		label: "Cleanup trigger",
		kind: "target",
		currentValue: workingTargetLabel(config.threshold),
		description: "Across this Pi profile · fixed tokens or a share of each model window",
	};
}

export function cleanupGoalRow(config: DynamiteConfig): PanelRow {
	return {
		id: "cleanupGoal", label: "After cleanup", kind: "target",
		currentValue: config.cleanupGoalPercent ? config.cleanupGoalPercent + "% of trigger" : "Auto",
		description: "Desired occupancy after a major cleanup. Keep needed evidence even above the goal.",
	};
}

export function panelCategories(config: DynamiteConfig): PanelCategory[] {
	return [
		{
			id: "settings",
			label: "Settings",
			rows: [
				workingTargetRow(config), cleanupGoalRow(config),
				{
					id: "enabled",
					label: "pi-dynamite",
					description:
						"Projection, triggers and reduce queue; off leaves the request untouched",
					currentValue: config.enabled ? "on" : "off",
					kind: "choice",
					values: ["on", "off"],
				},
				{
					id: "autoCompress",
					label: "Async compression",
					description:
						"Background summaries make separate, potentially paid model calls",
					currentValue: config.autoCompress ? "on" : "off",
					kind: "choice",
					values: ["on", "off"],
				},
				{
					id: "queueThresholdTokens",
					label: "Fallback queue threshold",
					description:
						"Queue trigger when occupancy is unknown; also caps high-water batching",
					currentValue: String(config.queueThresholdTokens),
					kind: "choice",
					values: PANEL_QUEUE_TOKENS,
				},
				{
					id: "protectedSteps",
					label: "Protected steps",
					description:
						"Newest agentic steps never compressed or reduced (either rule protects; floor 2)",
					currentValue: String(config.protectedTail.steps),
					kind: "choice",
					values: PANEL_STEPS,
				},
				{
					id: "protectedTokens",
					label: "Protected tokens",
					description:
						"Newest tokens never compressed or reduced (either rule protects)",
					currentValue: String(config.protectedTail.tokens),
					kind: "choice",
					values: PANEL_TAIL_TOKENS,
				},
			],
		},
		{
			id: "compression",
			label: "Compression policy",
			rows: [
				{
					id: "compressionWindowTokens",
					label: "Window (min)",
					description:
						"Uncompressed region below this size is left alone; a window is at least this large",
					currentValue: String(config.compressionWindowTokens),
					kind: "choice",
					values: PANEL_WINDOW_TOKENS,
				},
				{
					id: "compressionMaxWindowTokens",
					label: "Window (max)",
					description:
						"Upper bound for one compression call; a single oversized turn may exceed it",
					currentValue: String(config.compressionMaxWindowTokens),
					kind: "choice",
					values: PANEL_MAX_WINDOW_TOKENS,
				},
				{
					id: "compressionContextSteps",
					label: "Context steps",
					description:
						"Assistant steps of earlier, already-compressed context sent before the target (0 sends none)",
					currentValue: String(config.compressionContextSteps),
					kind: "choice",
					values: PANEL_CONTEXT_STEPS,
				},
				{
					id: COMPRESSION_MODEL_ROW_ID,
					label: "Compression model",
					description:
						"Model used for async compression; defaults to the session model when unset",
					currentValue: config.compressionModel ?? SESSION_MODEL_CHOICE,
					kind: "model",
				},
				{
					id: COMPRESSION_THINKING_ROW_ID,
					label: "Thinking level",
					description:
						"Reasoning effort for the compression model; inherit the session model level when unset",
					currentValue:
						config.compressionThinkingLevel ?? SESSION_THINKING_CHOICE,
					kind: "choice",
					values: [SESSION_THINKING_CHOICE, ...PANEL_THINKING_LEVELS],
				},
				{
					id: "compressionMaxOutputTokens",
					label: "Output cap",
					description:
						"Provider output cap per attempt; 0 uses the provider default",
					currentValue: String(config.compressionMaxOutputTokens),
					kind: "choice",
					values: PANEL_OUTPUT_TOKENS,
				},
				{
					id: COMPRESSION_ATTEMPTS_ROW_ID,
					label: "Attempts per model",
					description:
						"Calls per model, including the first call; a fixed window is never reshaped between attempts",
					currentValue: String(config.compressionAttemptsPerModel),
					kind: "choice",
					values: PANEL_COMPRESSION_ATTEMPTS,
				},
				{
					id: COMPRESSION_FALLBACK_MODELS_ROW_ID,
					label: "Fallback models",
					description:
						"Ordered comma-separated provider/model chain after the primary compressor; empty disables it",
					currentValue:
						config.compressionFallbackModels.length > 0
							? config.compressionFallbackModels.join(", ")
							: "(none)",
					kind: "model-list",
				},
				{
					id: COMPRESSION_SESSION_FALLBACK_ROW_ID,
					label: "Fallback to session",
					description:
						"Try the model active in this session only after the configured fallback chain",
					currentValue: config.compressionFallbackToSessionModel ? "on" : "off",
					kind: "choice",
					values: ["on", "off"],
				},
			],
		},
	];
}

/**
 * Flattened settings rows, in panel order. The dialog-based fallback and the
 * non-TUI hosts consume this; the TUI walks `panelCategories` directly.
 */
export function panelRows(config: DynamiteConfig): PanelRow[] {
	return panelCategories(config).flatMap((category) => category.rows);
}

function positiveInt(value: string, id: string): number {
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed <= 0)
		throw new Error(`${id}: "${value}" is not a positive integer`);
	return parsed;
}

/** 0 is a real value for the context-steps row, so the floor is 0, not 1. */
function nonNegativeInt(value: string, id: string): number {
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 0)
		throw new Error(`${id}: "${value}" is not a non-negative integer`);
	return parsed;
}

function toggle(value: string, id: string): boolean {
	if (value === "on") return true;
	if (value === "off") return false;
	throw new Error(`${id}: expected on/off, got "${value}"`);
}

/**
 * Applies one panel change. Throws on unknown ids or unusable values so a bad
 * row can never silently corrupt the config file.
 */
export function applyPanelChange(
	config: DynamiteConfig,
	id: string,
	value: string,
): DynamiteConfig {
	switch (id) {
		case "enabled":
			return { ...config, enabled: toggle(value, id) };
		case "autoCompress":
			return { ...config, autoCompress: toggle(value, id) };
		case "workingTarget": {
			const input = value.trim();
			if (/^\d+%$/.test(input)) {
				const percentage = positiveInt(input.slice(0, -1), id);
				if (percentage > MAX_TRIGGER_PERCENTAGE) throw new Error("Target exceeds " + MAX_TRIGGER_PERCENTAGE + "%");
				return { ...config, threshold: { mode: "percentage", percentage } };
			}
			if (!/^\d+k?$/i.test(input)) throw new Error("Enter a positive token count, e.g. 225000 or 225k");
			const tokens = positiveInt(input.replace(/k$/i, "000"), id);
			return { ...config, threshold: { mode: "tokens", tokens } };
		}
		case "protectedSteps":
			return {
				...config,
				protectedTail: {
					...config.protectedTail,
					steps: Math.max(MIN_PROTECTED_STEPS, positiveInt(value, id)),
				},
			};
		case "protectedTokens":
			return {
				...config,
				protectedTail: { ...config.protectedTail, tokens: positiveInt(value, id) },
			};
		case "compressionWindowTokens": {
			const min = positiveInt(value, id);
			// Writing the minimum must never leave the file with min > max.
			return {
				...config,
				compressionWindowTokens: min,
				compressionMaxWindowTokens: Math.max(
					config.compressionMaxWindowTokens,
					min,
				),
			};
		}
		case "compressionMaxWindowTokens": {
			const cap = positiveInt(value, id);
			return {
				...config,
				compressionMaxWindowTokens: Math.max(cap, config.compressionWindowTokens),
			};
		}
		case "compressionContextSteps":
			return {
				...config,
				compressionContextSteps: nonNegativeInt(value, id),
			};
		case "compressionMaxOutputTokens":
			return {
				...config,
				compressionMaxOutputTokens: nonNegativeInt(value, id),
			};
		case COMPRESSION_ATTEMPTS_ROW_ID:
			return {
				...config,
				compressionAttemptsPerModel: positiveInt(value, id),
			};
		case COMPRESSION_FALLBACK_MODELS_ROW_ID: {
			const models = value
				.split(",")
				.map((model) => model.trim())
				.filter(Boolean);
			return { ...config, compressionFallbackModels: models };
		}
		case COMPRESSION_SESSION_FALLBACK_ROW_ID:
			return {
				...config,
				compressionFallbackToSessionModel: toggle(value, id),
			};
		case "queueThresholdTokens":
			return { ...config, queueThresholdTokens: positiveInt(value, id) };
		case COMPRESSION_THINKING_ROW_ID: {
			const { compressionThinkingLevel: _configured, ...rest } = config;
			if (value === SESSION_THINKING_CHOICE) return rest;
			if ((PANEL_THINKING_LEVELS as readonly string[]).includes(value))
				return {
					...rest,
					compressionThinkingLevel: value as DynamiteConfig["compressionThinkingLevel"],
				};
			throw new Error(`${id}: unsupported thinking level "${value}"`);
		}
		case COMPRESSION_MODEL_ROW_ID: {
			const { compressionModel: _configured, ...rest } = config;
			if (value === SESSION_MODEL_CHOICE) return rest;
			if (!value.trim()) throw new Error(`${id}: empty model choice`);
			return { ...rest, compressionModel: value.trim() };
		}
		default:
			throw new Error(`unknown setting: ${id}`);
	}
}
