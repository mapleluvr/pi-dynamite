import type { ProtocolRoute } from "./protocol.ts";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { extname, join } from "node:path";
import type { DynamiteConfig, TokenProfile } from "./config.ts";
import { dynamiteRoot } from "./store.ts";
import { assetFor, modelIdentity, type TokenizerFamily } from "./tokenizer-families.ts";
import type { FeedbackOptions } from "./vendor/step-feedback.js";

export type FeedbackModel = Pick<TokenProfile, "provider" | "model"> & ProtocolRoute;
type Counter = (text: string) => number;
type Selection = Pick<FeedbackOptions, "countText"> & {
	status: string;
	family?: TokenizerFamily;
	empirical?: boolean;
	issue?: "checksum mismatch" | "asset missing" | "encoder unavailable";
};
const load = createRequire(import.meta.url);
const builtins = new Map<string, Counter>();
const proxies = new WeakMap<Counter, Counter>();

function geminiProxy(raw: Counter) {
	let proxy = proxies.get(raw);
	if (!proxy) {
		proxy = text => Math.round(raw(text) * 0.97);
		proxies.set(raw, proxy);
	}
	return proxy;
}
// A parsed vocabulary may take much more memory than the asset on disk.
// Retain just the last optional vocabulary, and verify anew on profile changes.
let recent: { file: string; stamp: string; count: Counter } | undefined;

// Match Moonshot's _encode_text_piece boundaries. Python counts Unicode
// code points, and str.isspace() also accepts the four information separators.
export function* kimiPieces(text: string) {
	if (text.length <= 25_000) {
		yield text;
		return;
	}
	let start = 0, offset = 0, block = 0, run = 0, space = false;
	for (const ch of text) {
		const nextSpace = /[\p{White_Space}\u001c-\u001f]/u.test(ch);
		if (space !== nextSpace) run = 0;
		if (block === 400_000 || run === 25_000) {
			yield text.slice(start, offset);
			start = offset;
			run = 0;
			if (block === 400_000) block = 0;
		}
		offset += ch.length;
		block++;
		run++;
		space = nextSpace;
	}
	yield text.slice(start);
}

function assetCounter(asset: NonNullable<ReturnType<typeof assetFor>>, data: string): Counter {
	if (asset.pattern) {
		// tiktoken reads the published base64/rank lines directly. Historical
		// text, including literal control markers, never grants special tokens.
		const tokenizer = new (load("tiktoken").Tiktoken)(data, {}, asset.pattern);
		return text => {
			let total = 0;
			for (const part of kimiPieces(text)) total += tokenizer.encode_ordinary(part).length;
			return total;
		};
	}
	const tokenizer = new (load("@huggingface/tokenizers").Tokenizer)(JSON.parse(data), {});
	return text => tokenizer.encode(text, { add_special_tokens: false }).ids.length;
}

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
	const suffix = extname(asset.file ?? "tokenizer.json");
	const file = join(dynamiteRoot(agentDir), "tokenizers", asset.sha256 + suffix);
	const stat = statSync(file);
	const stamp = [stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join(":");
	if (recent?.file === file && recent.stamp === stamp) return recent.count;
	if (!stat.isFile() || stat.size !== asset.size) throw Error("checksum");
	const bytes = readFileSync(file);
	if (createHash("sha256").update(bytes).digest("hex") !== asset.sha256) throw Error("checksum");
	const count = assetCounter(asset, bytes.toString("utf8"));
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
	const identity = modelIdentity(active);
	const empirical = !profile?.encoding && (identity.gemini4 || identity.floating);
	const family = profile?.encoding ?? identity.family;
	if (!family || family === "estimate")
		return { status: family ? "estimate (explicit)" : "estimate (unmapped ID)" };
	try {
		const countText = counter(family, agentDir);
		if (empirical && identity.gemini4)
			return { countText: geminiProxy(countText), family, empirical, status: "gemma4 × 0.97 (estimate)" };
		if (empirical) return { countText, family, empirical, status: family + " (floating Flash estimate)" };
		const source = profile?.encoding ? "explicit" : identity.source;
		return { countText, family, status: family + " (" + source + ")" };
	} catch (error) {
		const why = error instanceof Error && error.message === "checksum" ? "checksum mismatch" :
			(error as NodeJS.ErrnoException)?.code === "ENOENT" ? "asset missing" : "encoder unavailable";
		// V4 and V4.1 share ordinary text but differ on special tokens.
		// Only a floating name may reuse V4, and only if V4.1 is absent.
		if (empirical && identity.floating && why === "asset missing") {
			try {
				const countText = counter("deepseek_v4", agentDir);
				return { countText, family: "deepseek_v4", empirical, status: "deepseek_v4 (floating Flash estimate)" };
			} catch { /* Offer the preferred V4.1 asset. */ }
		}
		return { family, empirical, issue: why, status: "estimate (" + family + ": " + why + ")" };
	}
}
