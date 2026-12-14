import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { DynamiteConfig, TokenProfile } from "./config.ts";
import { dynamiteRoot } from "./store.ts";
import { assetFor, familyForId, type TokenizerFamily } from "./tokenizer-families.ts";
import type { FeedbackOptions } from "./vendor/step-feedback.js";

export type FeedbackModel = Pick<TokenProfile, "provider" | "model" | "api">;
type Counter = (text: string) => number;
type Selection = FeedbackOptions & { status: string };
const load = createRequire(import.meta.url);
const builtins = new Map<string, Counter>();
// A parsed vocabulary may take much more memory than the asset on disk.
// Retain just the last optional vocabulary, and verify anew on profile changes.
let recent: { file: string; stamp: string; count: Counter } | undefined;

function counter(family: TokenizerFamily, agentDir?: string): Counter {
	const asset = assetFor(family);
	if (!asset) {
		// Harmony changes the special-token table. We encode ordinary text only.
		const name = family === "o200k_harmony" ? "o200k_base" : family;
		let count = builtins.get(name);
		if (!count) {
			const tokenizer = load("tiktoken").get_encoding(name);
			count = text => tokenizer.encode_ordinary(text).length;
			builtins.set(name, count);
		}
		return count;
	}
	if (!agentDir) throw Error("missing profile");
	const file = join(dynamiteRoot(agentDir), "tokenizers", asset.sha256 + ".json");
	const stat = statSync(file);
	const stamp = [stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join(":");
	if (recent?.file === file && recent.stamp === stamp) return recent.count;
	if (!stat.isFile() || stat.size !== asset.size) throw Error("checksum");
	const bytes = readFileSync(file);
	if (createHash("sha256").update(bytes).digest("hex") !== asset.sha256) throw Error("checksum");
	const tokenizer = new (load("@huggingface/tokenizers").Tokenizer)(JSON.parse(bytes.toString("utf8")), {});
	const count: Counter = text => tokenizer.encode(text, { add_special_tokens: false }).ids.length;
	recent = { file, stamp, count };
	return count;
}

export const routeKey = (active: FeedbackModel) => JSON.stringify([active.provider, active.model, active.api]);

export function feedbackFor(config: DynamiteConfig, active?: FeedbackModel, agentDir?: string): Selection {
	if (!active) return { status: "no model" };
	const matches = (route: FeedbackModel) => route.provider === active.provider &&
		route.model === active.model && route.api === active.api;
	const profiles = config.tokenProfiles?.filter(matches);
	if (profiles && profiles.length > 1) return { status: "ambiguous profiles" };
	const profile = profiles?.[0];
	const trustUsage = profile?.trustUsage === true ? matches : undefined;
	const family = profile?.encoding ?? familyForId(active.model);
	if (!family || family === "estimate")
		return { trustUsage, status: family ? "estimate (explicit)" : "estimate (unmapped ID)" };
	try {
		const countText = counter(family, agentDir);
		return { countText, trustUsage, status: family + (profile?.encoding ? " (explicit)" : " (model ID)") };
	} catch (error) {
		const why = error instanceof Error && error.message === "checksum" ? "checksum mismatch" :
			(error as NodeJS.ErrnoException)?.code === "ENOENT" ? "asset missing" : "encoder unavailable";
		return { trustUsage, status: "estimate (" + family + ": " + why + ")" };
	}
}
