/**
 * Extension configuration.
 *
 * Lives in `<Pi agent directory>/dynamite/config.json` next to the per-session
 * stores. Defaults mirror docs/ctx-runtime-model.md: occupancy threshold 65%
 * (clamped at 80%), protected tail 5 steps || 10000 tokens (the unit is the
 * agentic step), queue threshold 30000 tokens of local material.
 */

import { type Template, isTemplate, validApi } from "./protocol.ts";
import { mkdirSync, readFileSync, statSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	DEFAULT_PROTECTED_TAIL,
	MIN_PROTECTED_STEPS,
	normalizeProtectedTail,
	type ProtectedConfig,
} from "./protected-tail.ts";
import { QUEUE_THRESHOLD_TOKENS, type OccupancyThreshold } from "./queue.ts";
import { dynamiteRoot } from "./store.ts";
import { isFamily, type TokenizerFamily } from "./tokenizer-families.ts";

export type TokenProfile = {
	provider: string;
	model: string;
	api: string;
	/** Reserve matching signed replies independently of occupancy calibration. */
	trustReasoningOutput?: boolean;
	/** GPT Responses only. Omitted leaves the host's replay policy intact. */
	reasoningReplay?: "current_turn" | "selective";
	/** Operator-defined input cap measured in the configured wire metric, independent of max output. */
	hardInputTokens?: number;
	/** Conservative local allowance per inline image. Never evidence for an automatic cut. */
	imageReserveTokens?: number | "pause";
	encoding?: TokenizerFamily | "estimate";
};

export type DynamiteConfig = {
	workerPolicy?: "inherit" | "manual";
	tokenProfiles?: TokenProfile[];
	protocolTemplates?: Record<string, Template>;
	/** Derived on read only. Never write a partial configuration back over the user's file. */
	profileErrors?: { message: string; protocolApi?: string; route?: Pick<TokenProfile, "provider" | "model" | "api"> }[];
	reviewTools?: boolean;
	showTokenHints?: boolean;
	enabled: boolean;
	threshold: OccupancyThreshold;
	/** Absent means Auto. Otherwise retain this percentage of the effective trigger. */
	cleanupGoalPercent?: number;
	protectedTail: ProtectedConfig;
	queueThresholdTokens: number;
	/** Start async compression runs without waiting for a trigger. */
	autoCompress: boolean;
	/** Windows below this size are not worth a model call. */
	compressionWindowTokens: number;
	/** Upper bound for one compression window (a single step may exceed it). */
	compressionMaxWindowTokens: number;
	/**
	 * Provider output cap for one summary. `0` (the default) leaves the cap to the
	 * host model. A capped/truncated result retries the same fixed window before
	 * trying the next configured model.
	 */
	compressionMaxOutputTokens: number;
	/** P1 guidance handed to the summarizer. */
	compressionInstructions: string;
	/**
	 * Assistant steps of already-covered context sent with each window so the
	 * summary keeps continuity. 0 sends the target alone.
	 */
	compressionContextSteps: number;
	/** Number of attempts made for each model before moving to the next fallback. */
	compressionAttemptsPerModel: number;
	/** Ordered provider/model fallback chain after the primary compressor. */
	compressionFallbackModels: string[];
	/** Append the active session model after configured fallback models. */
	compressionFallbackToSessionModel: boolean;
	/** Thinking level passed to Pi compact(); unset inherits the session level when using its model. */
	compressionThinkingLevel?: CompressionThinkingLevel;
	/** "provider/model" used for async compression; resolved by the host registry. */
	compressionModel?: string;
};

export const COMPRESSION_THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;
export type CompressionThinkingLevel =
	(typeof COMPRESSION_THINKING_LEVELS)[number];

/**
 * Pi's summarizer frames the call with its checkpoint template
 * (`## Goal` / `## Constraints` / `## Progress` / `## Next Steps`). The
 * configured instructions complement that template.
 */
export const DEFAULT_COMPRESSION_INSTRUCTIONS = [
	"Keep exact identifiers — paths, symbols, commands, error strings, model names — and the reasons behind decisions.",
	"Drop acknowledgements, restated instructions and dead ends that left no trace; prefer dense facts over prose.",
].join("\n");

export const DEFAULT_CONFIG: DynamiteConfig = {
	enabled: true,
	threshold: { mode: "percentage", percentage: 65 },
	protectedTail: DEFAULT_PROTECTED_TAIL,
	queueThresholdTokens: QUEUE_THRESHOLD_TOKENS,
	// Opt-in because background summaries add provider calls and become candidates
	// for later request projection.
	autoCompress: false,
	compressionWindowTokens: 20000,
	compressionMaxWindowTokens: 60000,
	compressionMaxOutputTokens: 0,
	compressionInstructions: DEFAULT_COMPRESSION_INSTRUCTIONS,
	compressionContextSteps: 4,
	compressionAttemptsPerModel: 3,
	compressionFallbackModels: [],
	compressionFallbackToSessionModel: false,
};

export const CONFIG_FILE_NAME = "config.json";

export function configPath(agentDir: string): string {
	return join(dynamiteRoot(agentDir), CONFIG_FILE_NAME);
}

function asPositiveNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: undefined;
}

function readBoolean(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function asPositiveInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0
		? value
		: undefined;
}

/** 0 is meaningful for `compressionContextSteps`, so this differs from `asPositiveNumber`. */
function asNonNegativeInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 0
		? value
		: undefined;
}

function readThreshold(value: unknown): OccupancyThreshold | undefined {
	if (!value || typeof value !== "object") return undefined;
	const raw = value as {
		mode?: unknown;
		percentage?: unknown;
		tokens?: unknown;
	};
	if (raw.mode === "percentage") {
		const percentage = asPositiveNumber(raw.percentage);
		return percentage === undefined
			? undefined
			: { mode: "percentage", percentage };
	}
	if (raw.mode === "tokens") {
		const tokens = asPositiveInt(raw.tokens);
		return tokens === undefined ? undefined : { mode: "tokens", tokens };
	}
	return undefined;
}

/**
 * Reads the protected tail. `steps` is the unit since the step-granularity
 * change; a legacy `turns` value is accepted and read as steps so an existing
 * file keeps its intent instead of silently falling back to the default.
 */
function readProtectedTail(value: unknown): ProtectedConfig | undefined {
	if (!value || typeof value !== "object") return undefined;
	const raw = value as { steps?: unknown; turns?: unknown; tokens?: unknown };
	const steps = asPositiveNumber(raw.steps ?? raw.turns);
	const tokens = asPositiveNumber(raw.tokens);
	if (steps === undefined || tokens === undefined) return undefined;
	return normalizeProtectedTail({ steps, tokens });
}

/** Coerces arbitrary parsed JSON into a usable config, collecting what it dropped. */
export function normalizeConfig(raw: unknown): {
	config: DynamiteConfig;
	warnings: string[];
} {
	const warnings: string[] = [];
	const config: DynamiteConfig = {
		...DEFAULT_CONFIG,
		threshold: { ...DEFAULT_CONFIG.threshold },
	};
	if (!raw || typeof raw !== "object") {
		if (raw !== undefined && raw !== null)
			warnings.push("config is not an object; using defaults");
		return { config, warnings };
	}
	const input = raw as Record<string, unknown>;

	for (const key of ["reviewTools", "showTokenHints"] as const) {
		const value = readBoolean(input[key]);
		if (value !== undefined) config[key] = value;
		else if (input[key] !== undefined) warnings.push(`${key} must be a boolean; using default`);
	}
	if (input.protocolTemplates !== undefined) {
		const values = input.protocolTemplates;
		if (!values || typeof values !== "object" || Array.isArray(values)) {
			const message = "Fix protocolTemplates in dynamite/config.json before sending.";
			warnings.push(message);
			(config.profileErrors ??= []).push({ message });
		} else {
			config.protocolTemplates = {};
			for (const [api, value] of Object.entries(values)) {
				if (validApi(api) && isTemplate(value)) config.protocolTemplates[api] = value;
				else {
					const message = validApi(api) ? "Invalid global template for " + api + ". Repair with /ctx-protocol " + api + " auto."
						: "Fix invalid API name in dynamite/config.json protocolTemplates.";
					warnings.push(message);
					(config.profileErrors ??= []).push({ message, protocolApi: api });
				}
			}
		}
	}
	if (input.tokenProfiles !== undefined) {
		const profiles = input.tokenProfiles;
		const invalid = (field: string, route?: Pick<TokenProfile, "provider" | "model" | "api">) => {
			const message = `Fix ${field} in dynamite/config.json before sending.`;
			warnings.push(message);
			(config.profileErrors ??= []).push({ message, route });
		};
		if (!Array.isArray(profiles)) invalid("tokenProfiles");
		else {
			config.tokenProfiles = [];
			for (const [i, p] of profiles.entries()) {
				const field = `tokenProfiles[${i}]`;
				if (!p || ![p.provider, p.model, p.api].every(key => typeof key === "string" && key.trim())) {
					invalid(field + " (provider, model and api required)");
					continue;
				}
				const { provider, model, api, trustReasoningOutput, reasoningReplay, encoding, hardInputTokens, imageReserveTokens } = p;
				const route = { provider, model, api };
				if ((trustReasoningOutput !== undefined && typeof trustReasoningOutput !== "boolean") ||
					(reasoningReplay !== undefined && reasoningReplay !== "current_turn" && reasoningReplay !== "selective") ||
					(imageReserveTokens !== undefined && imageReserveTokens !== "pause" && asPositiveInt(imageReserveTokens) === undefined) ||
					(hardInputTokens !== undefined && (asPositiveInt(hardInputTokens) === undefined || !isFamily(encoding))) ||
					(encoding !== undefined && encoding !== "estimate" && !isFamily(encoding))) {
					invalid(field, route);
					continue;
				}
				config.tokenProfiles.push({ ...route, trustReasoningOutput, encoding, hardInputTokens, imageReserveTokens,
					...(reasoningReplay ? { reasoningReplay } : {}) });
			}
		}
	}

	if (input.workerPolicy === "inherit" || input.workerPolicy === "manual") config.workerPolicy = input.workerPolicy;
	else if (input.workerPolicy !== undefined) {
		config.workerPolicy = "manual";
		warnings.push("workerPolicy must be inherit or manual; leaving worker selection to the host");
	}
	const enabled = readBoolean(input.enabled);
	if (enabled !== undefined) config.enabled = enabled;
	else if (input.enabled !== undefined)
		warnings.push("enabled must be a boolean; using default");

	const threshold = readThreshold(input.threshold);
	if (threshold) config.threshold = threshold;
	else if (input.threshold !== undefined)
		warnings.push("threshold is malformed; using default");

	const goal = input.cleanupGoalPercent;
	if (typeof goal === "number" && Number.isInteger(goal) && goal > 0 && goal < 100)
		config.cleanupGoalPercent = goal;
	else if (goal !== undefined)
		warnings.push("cleanupGoalPercent must be a whole percentage from 1 to 99; using Auto");

	const protectedTail = readProtectedTail(input.protectedTail);
	if (protectedTail) config.protectedTail = protectedTail;
	else if (input.protectedTail !== undefined)
		warnings.push("protectedTail is malformed; using default");
	if (config.protectedTail.steps < MIN_PROTECTED_STEPS) {
		warnings.push(
			`protectedTail.steps below the floor (${MIN_PROTECTED_STEPS}); raised`,
		);
		config.protectedTail = normalizeProtectedTail(config.protectedTail);
	}

	const queueThreshold = asPositiveNumber(input.queueThresholdTokens);
	if (queueThreshold !== undefined) config.queueThresholdTokens = queueThreshold;
	else if (input.queueThresholdTokens !== undefined)
		warnings.push("queueThresholdTokens is malformed; using default");

	const autoCompress = readBoolean(input.autoCompress);
	if (autoCompress !== undefined) config.autoCompress = autoCompress;
	else if (input.autoCompress !== undefined)
		warnings.push("autoCompress must be a boolean; using default");

	const windowTokens = asPositiveNumber(input.compressionWindowTokens);
	if (windowTokens !== undefined) config.compressionWindowTokens = windowTokens;
	else if (input.compressionWindowTokens !== undefined)
		warnings.push("compressionWindowTokens is malformed; using default");

	const windowCap = asPositiveNumber(input.compressionMaxWindowTokens);
	if (windowCap !== undefined) config.compressionMaxWindowTokens = windowCap;
	else if (input.compressionMaxWindowTokens !== undefined)
		warnings.push("compressionMaxWindowTokens is malformed; using default");
	if (config.compressionMaxWindowTokens < config.compressionWindowTokens) {
		warnings.push(
			"compressionMaxWindowTokens is below compressionWindowTokens; raised to the minimum",
		);
		config.compressionMaxWindowTokens = config.compressionWindowTokens;
	}

	// 0 means "let the provider/model decide", so this one allows zero.
	const outputCap = asNonNegativeInt(input.compressionMaxOutputTokens);
	if (outputCap !== undefined) config.compressionMaxOutputTokens = outputCap;
	else if (input.compressionMaxOutputTokens !== undefined)
		warnings.push(
			"compressionMaxOutputTokens must be a non-negative integer; using default",
		);

	if (
		typeof input.compressionInstructions === "string" &&
		input.compressionInstructions.trim()
	) {
		config.compressionInstructions = input.compressionInstructions;
	} else if (input.compressionInstructions !== undefined) {
		warnings.push(
			"compressionInstructions must be a non-empty string; using default",
		);
	}

	const contextSteps = asNonNegativeInt(input.compressionContextSteps);
	if (contextSteps !== undefined) config.compressionContextSteps = contextSteps;
	else if (input.compressionContextSteps !== undefined)
		warnings.push(
			"compressionContextSteps must be a non-negative integer; using default",
		);

	const attempts = asPositiveInt(input.compressionAttemptsPerModel);
	if (attempts !== undefined) config.compressionAttemptsPerModel = attempts;
	else if (input.compressionAttemptsPerModel !== undefined)
		warnings.push(
			"compressionAttemptsPerModel must be a positive integer; using default",
		);

	if (input.compressionFallbackModels !== undefined) {
		if (
			Array.isArray(input.compressionFallbackModels) &&
			input.compressionFallbackModels.every(
				(model) => typeof model === "string" && model.trim().length > 0,
			)
		) {
			config.compressionFallbackModels = input.compressionFallbackModels.map((model) =>
				model.trim(),
			);
		} else {
			warnings.push(
				"compressionFallbackModels must be an array of non-empty strings; using default",
			);
		}
	}

	const fallbackToSession = readBoolean(input.compressionFallbackToSessionModel);
	if (fallbackToSession !== undefined)
		config.compressionFallbackToSessionModel = fallbackToSession;
	else if (input.compressionFallbackToSessionModel !== undefined)
		warnings.push(
			"compressionFallbackToSessionModel must be a boolean; using default",
		);

	if (input.compressionThinkingLevel !== undefined) {
		if (
			typeof input.compressionThinkingLevel === "string" &&
			(COMPRESSION_THINKING_LEVELS as readonly string[]).includes(
				input.compressionThinkingLevel,
			)
		) {
			config.compressionThinkingLevel =
				input.compressionThinkingLevel as CompressionThinkingLevel;
		} else {
			warnings.push(
				"compressionThinkingLevel is malformed; using the session level",
			);
		}
	}

	if (
		typeof input.compressionModel === "string" &&
		input.compressionModel.trim()
	) {
		config.compressionModel = input.compressionModel.trim();
	} else if (input.compressionModel !== undefined) {
		warnings.push("compressionModel must be a non-empty string; ignoring");
	}

	return { config, warnings };
}

/**
 * Cache for the parsed config file. The request path asks for the config
 * several times per provider request, and the file only changes when this
 * extension writes it or the user edits it: match the file identity, mtime and size, plus an
 * explicit invalidation from `writeConfig`.
 */
const configCache = new Map<
	string,
	{ mtimeMs: number; ino: number; size: number; config: DynamiteConfig; warnings: string[] }
>();

/** Copies the mutable parts so callers can never mutate the cached config. */
function cloneConfig(config: DynamiteConfig): DynamiteConfig {
	return {
		...config,
		threshold: { ...config.threshold },
		protectedTail: { ...config.protectedTail },
		compressionFallbackModels: [...config.compressionFallbackModels],
		...(config.protocolTemplates ? { protocolTemplates: { ...config.protocolTemplates } } : {}),
		...(config.tokenProfiles ? { tokenProfiles: config.tokenProfiles.map(p => ({...p})) } : {}),
		...(config.profileErrors ? { profileErrors: config.profileErrors.map(e => ({ ...e, route: e.route && { ...e.route } })) } : {}),
	};
}

export function readConfig(agentDir: string): {
	config: DynamiteConfig;
	path: string;
	warnings: string[];
} {
	const path = configPath(agentDir);
	const unreadable = () => {
		configCache.delete(path);
		const message = "Cannot read dynamite/config.json. Check permissions and JSON before sending.";
		const config = cloneConfig(DEFAULT_CONFIG);
		config.workerPolicy = "manual";
		config.profileErrors = [{ message }];
		return { config, path, warnings: [message] };
	};
	let stamp: { mtimeMs: number; ino: number; size: number } | undefined;
	try {
		const stat = statSync(path);
		stamp = { mtimeMs: stat.mtimeMs, ino: stat.ino, size: stat.size };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return unreadable();
		stamp = undefined;
	}

	const cached = configCache.get(path);
	if (
		cached &&
		stamp &&
		cached.mtimeMs === stamp.mtimeMs && cached.ino === stamp.ino &&
		cached.size === stamp.size
	) {
		return {
			config: cloneConfig(cached.config),
			path,
			warnings: cached.warnings,
		};
	}

	if (!stamp) {
		configCache.delete(path);
		return {
			config: cloneConfig(DEFAULT_CONFIG),
			path,
			warnings: [],
		};
	}

	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return unreadable();
		const { config, warnings } = normalizeConfig(parsed);
		configCache.set(path, { ...stamp, config, warnings });
		return { config: cloneConfig(config), path, warnings };
	} catch {
		// A JSON parse error may quote private configuration values.
		return unreadable();
	}
}

export function writeConfig(agentDir: string, config: DynamiteConfig): string {
	if (config.profileErrors?.length) throw Error(config.profileErrors[0].message);
	const path = configPath(agentDir);
	mkdirSync(dirname(path), { recursive: true });
	// An older caller may still pass its unnormalized profile to this writer.
	const json = JSON.stringify(config, function (key, value) {
		return key === "trustUsage" && this !== config.protocolTemplates ? undefined : value;
	}, 2);
	replaceConfig(path, () => json);
	return path;
}

// Serialize writers across Pi processes. Readers only see complete files.
// Never delete another writer's staging file on contention.
function replaceConfig(path: string, build: () => string) {
	const temp = path + ".writing";
	writeFileSync(temp, "", { flag: "wx", mode: 0o600 });
	try {
		writeFileSync(temp, build() + "\n", "utf8");
		renameSync(temp, path);
		configCache.delete(path);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}

// Patch only this key, preserving unrelated and newer settings verbatim as
// JSON values, including keys unknown to this version of the extension.
export function writeProtocolTemplate(agentDir: string, api: string, value: Template | "auto") {
	if (!validApi(api) || !(value === "auto" || isTemplate(value))) throw Error("Invalid protocol mapping");
	const path = configPath(agentDir);
	mkdirSync(dirname(path), { recursive: true });
	let saved: DynamiteConfig["protocolTemplates"];
	replaceConfig(path, () => {
		let raw;
		try { raw = JSON.parse(readFileSync(path, "utf8")); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			raw = {};
		}
		if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
			(raw.protocolTemplates !== undefined && (!raw.protocolTemplates ||
				typeof raw.protocolTemplates !== "object" || Array.isArray(raw.protocolTemplates))))
			throw Error("Check dynamite/config.json");
		const next = { ...raw.protocolTemplates };
		if (value === "auto") delete next[api];
		else next[api] = value;
		if (Object.keys(next).length) raw.protocolTemplates = next;
		else delete raw.protocolTemplates;
		saved = normalizeConfig(raw).config.protocolTemplates;
		return JSON.stringify(raw, null, 2);
	});
	return saved;
}
