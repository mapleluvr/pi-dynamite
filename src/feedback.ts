import { createRequire } from "node:module";
import type { DynamiteConfig, TokenProfile } from "./config.ts";
import type { FeedbackOptions } from "./vendor/step-feedback.js";

export type FeedbackModel = Pick<TokenProfile, "provider" | "model" | "api">;
type Encoding = NonNullable<TokenProfile["encoding"]>;
const load = createRequire(import.meta.url);
const encoders = new Map<Encoding, FeedbackOptions["countText"]>();

function encoder(name: Encoding): FeedbackOptions["countText"] {
	if (!encoders.has(name)) {
		try {
			const { Tokenizer } = load("ai-tokenizer");
			const encoding = name === "o200k_base"
				? load("ai-tokenizer/encoding/o200k_base")
				: load("ai-tokenizer/encoding/cl100k_base");
			const tokenizer = new Tokenizer(encoding);
			encoders.set(name, text => tokenizer.count(text));
		} catch {
			encoders.set(name, undefined);
		}
	}
	return encoders.get(name);
}

export function feedbackFor(config: DynamiteConfig, active?: FeedbackModel): FeedbackOptions {
	if (!active) return {};
	const matches = (route: FeedbackModel) => route.provider === active.provider &&
		route.model === active.model && route.api === active.api;
	const profiles = config.tokenProfiles?.filter(matches);
	if (profiles?.length !== 1) return {};
	const profile = profiles[0];
	return {
		trustUsage: profile.trustUsage === true ? matches : undefined,
		countText: profile.encoding ? encoder(profile.encoding) : undefined,
	};
}
