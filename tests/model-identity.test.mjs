import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { assetFor } from "../src/tokenizer-families.ts";
import { feedbackFor } from "../src/feedback.ts";
import { routePolicy } from "../src/admission.ts";
import { routeDetails } from "../src/tokenizer-ui.ts";
import { outputWitness, materialCounter } from "../src/material.ts";
import { sizingFor } from "../src/occupancy.ts";

const chat = "openai-completions", responses = "openai-responses", anthropic = "anthropic-messages";
const route = (model, api = chat, provider = "proxy") => ({ provider, model, api, contextWindow: 272000 });
const neon = route("gemini-4-neon-cc-format", anthropic, "AnyRouter");
const astra = route("gpt-6-astra-cc-format", responses, "AnyRouter");
const image = { type: "image", mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAoAAAAHgAQAAAAAdquFJAAAAPUlEQVR42u3BAQ0AAADCoPdPbQ43oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADgzwCX4AABS8wbSgAAAABJRU5ErkJggg==" };
function cost(r) {
	const n = materialCounter(r);
	return n({ role: "toolResult", content: [image] }) - n({ role: "toolResult", content: [] });
}

test("Gemini 4 proxies follow reviewed identities across transports; routing suffixes stay local", () => {
	for (const r of [neon, route("gemini-4-carbon", responses), route("gemini-4-argon"),
		route("openrouter/google/gemini-4-neon:free", anthropic)]) {
		const p = routePolicy({}, r, import.meta.dirname);
		assert.equal(p.family, "gemma4");
		assert.ok(p.empirical);
		assert.equal(p.countText, undefined);
		assert.equal(p.images, 8192);
		assert.equal(cost(r), 1120);
		assert.match(routeDetails(r, p), /1,120/);
		if (r.api === chat) assert.doesNotMatch(routeDetails(r, p), /Image sizing +Adaptive/);
	}
	for (const r of [route(neon.model), route(astra.model), route("gemini-4-carbon-cc-format", chat, "AnyRouter"),
		route("gpt-6-astra-cc-format-cc-format", responses, "AnyRouter"), route("other/gemini-4-carbon"),
		route("deepseek-flash-preview"), route("gemini-4-hydrogen")]) {
		assert.equal(feedbackFor({}, r).family, undefined);
		assert.equal(cost(r), 8192);
	}
	assert.equal(cost(route("gemini-3.5-flash", responses)), 8192);
});

test("GPT grid follows model identity while only Responses can witness output gain", () => {
	for (const r of [astra, route("gpt-6-astra"), route("gpt-5.6-sol", anthropic),
		route("openrouter/openai/gpt-6.2-sol-pro:batch", chat)]) {
		const profile = feedbackFor({}, r);
		assert.equal(profile.family, "o200k_base");
		assert.equal(cost(r), 361);
		assert.equal(routePolicy({}, r).images, 8192);
		assert.match(routeDetails(r, routePolicy({}, r)), /32 px/);
		const sample = { ...r, content: [{ type: "toolCall", arguments: {}, name: "read" }], usage: { reasoning: 1 } };
		assert.equal(outputWitness(sample, profile) !== undefined, r.api === responses);
	}
	for (const id of ["gpt-5-mini", "gpt-6-luna", "gpt-6-astra-healthcare"]) assert.equal(cost(route(id)), 8192);
});

test("identity sharing never merges profile overrides, endpoints or calibration scopes", () => {
	const canonical = { ...neon, model: "gemini-4-neon" };
	const config = { tokenProfiles: [{ ...canonical, encoding: "estimate", imageReserveTokens: "pause" }] };
	const p = routePolicy(config, neon, import.meta.dirname);
	assert.equal(p.family, "gemma4");
	assert.equal(p.images, 8192);
	assert.equal(routePolicy(config, canonical).images, undefined);
	const scope = (feedbackModel, endpoint) => sizingFor({}, { feedbackModel, endpoint }, import.meta.dirname).scope;
	const keys = [neon, canonical, { ...neon, api: responses }, { ...canonical, provider: "other" }].map(m => scope(m));
	assert.equal(new Set([...keys, scope(neon, "https://other.invalid")]).size, 5);
});

test("floating Flash shares text only; explicit V4 and provider pins keep their own tokenizer", () => {
	for (const provider of ["Mapleluv", "HFUTMaaS", "other"]) {
		const r = route("deepseek-flash", chat, provider);
		const p = routePolicy({}, r, import.meta.dirname);
		assert.equal(p.family, "deepseek_v4_1");
		assert.ok(p.empirical);
		assert.equal(cost(r), 8192);
		assert.equal(feedbackFor({ tokenProfiles: [{ ...r, encoding: "estimate" }] }, r).family, undefined);
	}
	assert.equal(feedbackFor({}, route("deepseek-v4-flash")).family, "deepseek_v4");
	assert.equal(feedbackFor({}, route("deepseek-v4-flash", chat, "deepseek")).family, "deepseek_v4_1");
});

if (process.env.DY_TEST_TOKENIZERS) {
	const files = process.env.DY_TEST_TOKENIZERS, dir = dirname(dirname(files));
	test("verified proxy counters improve estimates only, explicit pins stay exact", () => {
		const sample = "int x=314;你好!\\n".repeat(400);
		const flash = route("deepseek-flash");
		for (const [r, text, expected] of [[neon, sample, 3880], [flash, "<|place_holder_mm_span_0442|>", 1]]) {
			assert.equal(feedbackFor({}, r, dir).countText(text), expected);
			assert.equal(routePolicy({}, r, dir).countText, undefined);
		}
		const pin = (r, encoding) => routePolicy({ tokenProfiles: [{ ...r, encoding }] }, r, dir);
		assert.equal(pin(neon, "gemma4").countText(sample), 4000);
		assert.equal(pin(flash, "deepseek_v4").countText("<|place_holder_mm_span_0442|>"), 14);
	});

	test("floating Flash can reuse an installed V4 vocabulary without overriding a pinned version", t => {
		const root = mkdtempSync(join(tmpdir(), "dy-flash-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const path = join(root, "dynamite", "tokenizers");
		mkdirSync(path, { recursive: true });
		const file = assetFor("deepseek_v4").sha256 + ".json";
		copyFileSync(join(files, file), join(path, file));
		const r = route("deepseek-flash");
		assert.equal(feedbackFor({}, r, root).countText("<|place_holder_mm_span_0442|>"), 14);
		assert.equal(routePolicy({}, r, root).countText, undefined);
		assert.equal(feedbackFor({}, route("deepseek-v4.1-flash-1214"), root).issue, "asset missing");
		copyFileSync(join(files, file), join(path, assetFor("deepseek_v4_1").sha256 + ".json"));
		assert.equal(feedbackFor({}, r, root).issue, "checksum mismatch");
	});
}
