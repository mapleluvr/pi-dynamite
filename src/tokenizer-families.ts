/** A family identifies one tokenizer, not a model lineage or a cache namespace. */
import { protocol } from "./protocol.ts";
import assets from "./tokenizer-assets.json" with { type: "json" };

// Exact model IDs take precedence over the versioned series below.
const openAI = {
	o200k_base: [
		"o1", "o1-mini", "o1-preview", "o1-pro", "o3", "o3-mini", "o3-pro", "o4-mini",
		"gpt-4o", "gpt-4o-mini", "gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano", "gpt-4.5-preview",
	],
	o200k_harmony: ["gpt-oss-20b", "gpt-oss-120b", "gpt-oss-safeguard-20b"],
	cl100k_base: [
		"gpt-4", "gpt-4-turbo", "gpt-4-turbo-preview", "gpt-4-32k",
		"gpt-3.5", "gpt-3.5-turbo", "gpt-3.5-turbo-16k", "gpt-35-turbo",
	],
	p50k_base: ["text-davinci-002", "text-davinci-003", "code-davinci-002"],
};

export type TokenizerFamily = keyof typeof openAI | keyof typeof assets;
export function isFamily(value: unknown): value is TokenizerFamily {
	return typeof value === "string" && (Object.hasOwn(openAI, value) || Object.hasOwn(assets, value));
}

type TokenizerAsset = (typeof assets)[keyof typeof assets] & { file?: string; pattern?: string };

export function assetFor(family: TokenizerFamily): TokenizerAsset | undefined {
	return Object.hasOwn(assets, family) ? assets[family as keyof typeof assets] : undefined;
}

const ids = new Map<string, TokenizerFamily>();
function add(family: TokenizerFamily, id: string) {
	const bare = id.slice(id.indexOf("/") + 1);
	// OpenRouter pins this ID to V3 in the reviewed catalog. The bare
	// deepseek-chat alias on other providers can refer to later versions.
	for (const key of bare === "deepseek-chat" ? [id] : [id, bare]) {
		if (ids.has(key) && ids.get(key) !== family) throw Error("Ambiguous tokenizer ID: " + key);
		ids.set(key, family);
	}
}
for (const family of Object.keys(openAI) as (keyof typeof openAI)[])
	for (const id of openAI[family]) add(family, "openai/" + id);
for (const family of Object.keys(assets) as (keyof typeof assets)[])
	for (const id of assets[family].models) add(family, id);

// Ordinary text only. Allow new minor revisions, but keep custom aliases
// and unreviewed variants out of the automatic family selection.
const gptSeries = new Map<string, TokenizerFamily>([
	["gpt-5", "o200k_base"],
	["gpt-6", "o200k_base"],
]);
const gptVariants = new Set([
	"mini", "nano", "pro", "chat", "codex", "codex-mini", "codex-max", "image-2", "cyber",
	"luna", "luna-pro", "terra", "terra-pro", "astra", "astra-pro", "astra-healthcare",
	"sol", "sol-pro", "sol-healthcare",
]);

// Deployment names as of 2026-12-14. Match only the provider's own ID;
// OpenRouter's qualified V4 Flash still points at the original tokenizer.
const aliases = new Map<string, Map<string, TokenizerFamily>>([
	["deepseek", new Map([
		["deepseek-flash", "deepseek_v4_1"],
		["deepseek-v4-flash", "deepseek_v4_1"],
		["deepseek-v4-flash-vision-exp", "deepseek_v4_1"],
	])],
	["kimi-coding", new Map([
		["k3", "kimi_k3"],
		["k3.1-pro", "kimi_k3"],
	])],
]);

// Only reviewed deployments can redirect an ID. Never rewrite the transport
// model, lookup key for user overrides, or calibration scope.
const anyRouter = new Map([
	["gemini-4-neon-cc-format", "gemini-4-neon"],
	["gpt-6-astra-cc-format", "gpt-6-astra"],
]);

type Model = { provider?: string; model: string };
export function modelIdentity({ provider, model }: Model) {
	const raw = model.toLowerCase();
	const alias = provider?.toLowerCase() === "anyrouter" ? anyRouter.get(raw) : undefined;
	const id = alias ?? raw;
	const pinned = aliases.get(provider ?? "")?.get(raw);
	const gemini4 = /^(?:openrouter\/)?(?:google\/)?gemini-4-(?:argon|carbon|neon)(?::(?:free|batch|tee|online))?$/.test(id);
	const grid = /^(?:openrouter\/)?(?:openai\/)?gpt-(?:5\.6-(?:sol|terra)|6(?:\.\d+)?-(?:astra|sol|terra))(?:-pro)?(?:-\d{4}-\d\d-\d\d)?(?::(?:free|batch|tee|online))?$/.test(id);
	// Scope of the Responses replay adapters. Keep transport capability
	// separate from the image estimator, even where the ID sets overlap.
	const gptReplay = familyForId(id) === "o200k_base" &&
		/^(?:openrouter\/)?(?:openai\/)?gpt-(?:5\.6|6)(?:[.:-]|$)/.test(id);
	const prefixSensitive = gptReplay && /(?:^|\/)gpt-6\.(?:[2-9]|\d{2,})(?:[-:]|$)/.test(id);
	const floating = !pinned && id === "deepseek-flash";
	const family: TokenizerFamily | undefined = pinned ?? (floating ? "deepseek_v4_1" : gemini4 ? "gemma4" : familyForId(id));
	return { id, family, gemini4, grid, gptReplay, prefixSensitive, floating, source: pinned || alias ? "provider alias" : "model ID" };
}

export function geminiMeter(route?: Model & { api: string }) {
	if (!route) return;
	const identity = modelIdentity(route);
	if (identity.gemini4) return 4;
	// Keep the three older SDK mappings on their original media policy.
	if (protocol(route) === "google-generative-ai" && identity.family === "gemma4") return 3;
}

export function familyForId(model: string): TokenizerFamily | undefined {
	const id = model.toLowerCase().replace(/^openrouter\//, "").replace(/:(?:free|batch|tee|online)$/, "");
	const exact = ids.get(id);
	if (exact) return exact;
	const openai = /^(?:openai\/)?([a-z0-9.-]+)$/.exec(id);
	if (!openai) return undefined;
	const base = openai[1].replace(/-\d{4}-\d{2}-\d{2}$/, "");
	const pinned = ids.get("openai/" + base);
	if (pinned) return pinned;
	const series = /^(gpt-\d+)(?:\.\d+)?(?:-(.+))?$/.exec(base);
	if (!series || (series[2] && !gptVariants.has(series[2]))) return undefined;
	return gptSeries.get(series[1]);
}
