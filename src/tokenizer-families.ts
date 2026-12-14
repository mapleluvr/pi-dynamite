/** A family identifies one tokenizer, not a model lineage or a cache namespace. */
import assets from "./tokenizer-assets.json" with { type: "json" };

// Reviewed IDs only. The Python tiktoken prefix table alone also accepts
// invented names. Keep gateway aliases and unknown future releases out.
const openAI = {
	o200k_base: [
		"o1", "o1-mini", "o1-preview", "o1-pro", "o3", "o3-mini", "o3-pro", "o4-mini",
		"gpt-4o", "gpt-4o-mini", "gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano", "gpt-4.5-preview",
		"gpt-5", "gpt-5-mini", "gpt-5-nano", "gpt-5-pro", "gpt-5-codex",
		"gpt-5.1", "gpt-5.1-codex", "gpt-5.1-codex-mini", "gpt-5.1-codex-max",
		"gpt-5.2", "gpt-5.2-codex", "gpt-5.2-chat", "gpt-5.2-pro", "gpt-5.3-codex",
		"gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-5.4-pro", "gpt-5.4-image-2",
		"gpt-5.5", "gpt-5.5-pro", "gpt-5.6-cyber", "gpt-5.6-sol", "gpt-5.6-sol-pro",
		"gpt-5.6-luna", "gpt-5.6-luna-pro", "gpt-5.6-terra", "gpt-5.6-terra-pro",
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

export function assetFor(family: TokenizerFamily) {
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

export function familyForId(model: string): TokenizerFamily | undefined {
	const id = model.toLowerCase().replace(/^openrouter\//, "").replace(/:(?:free|batch|tee|online)$/, "");
	const exact = ids.get(id);
	if (exact) return exact;
	// Only the dated OpenAI snapshots use this naming convention.
	const snapshot = /^(?:openai\/)?([a-z0-9.-]+)-\d{4}-\d{2}-\d{2}$/.exec(id);
	return snapshot ? ids.get("openai/" + snapshot[1]) : undefined;
}
