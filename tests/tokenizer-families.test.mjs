import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeConfig } from "../src/config.ts";
import { feedbackFor, kimiPieces } from "../src/feedback.ts";
import { familyForId, assetFor } from "../src/tokenizer-families.ts";

const route = { provider: "test", api: "openai-completions", model: "openai/gpt-4o" };
test("one family per tokenizer, including cross-generation aliases; no fuzzy brand matches", () => {
	for (const id of ["gpt-4o", "openai/gpt-4o-mini:batch", "openrouter/openai/gpt-4.1", "o3-mini", "gpt-5.1"])
		assert.equal(familyForId(id), "o200k_base", id);
	assert.equal(familyForId("gpt-oss-20b"), "o200k_harmony");
	assert.equal(familyForId("gpt-4"), "cl100k_base");
	assert.equal(familyForId("Qwen/Qwen3.6-27B:tee"), "qwen3_5");
	assert.equal(familyForId("qwen3.5-9b"), "qwen3_5");
	assert.equal(familyForId("radixark/daisyrose-27b"), "qwen3_8");
	assert.equal(familyForId("bytedance/ui-tars-1.5-7b"), "qwen2_5");
	assert.equal(familyForId("MiniMax/MiniMax-M3:batch"), "minimax_m3");
	assert.equal(familyForId("MiniMaxAI/MiniMax-M2.7"), "minimax_m2_5");
	assert.equal(familyForId("ibm-granite/granite-4.2-8b"), undefined);
	assert.equal(familyForId("tngtech/deepseek-r1t2-chimera"), "deepseek_r1_0528");
	assert.equal(familyForId("Qwen/Qwen2.5-VL-72B-Instruct"), familyForId("Qwen2.5-Coder-32B-Instruct"));
	assert.equal(familyForId("deepseek/deepseek-chat"), "deepseek_v3_0324");
	assert.equal(familyForId("deepseek-chat"), undefined, "the unqualified provider alias can float");
	// Different serializations of the same complete tokenizer. No second asset required.
	for (const id of ["qwen/qwen3-32b","qwen/qwen3-coder-next","Qwen/Qwen3-VL-8B-Instruct"])
		assert.equal(familyForId(id), "qwen3", id);
	assert.equal(familyForId("z-ai/glm-4.7-flash"), familyForId("zai-org/GLM-5"));
	assert.notEqual(familyForId("z-ai/glm-4.7-flash"), familyForId("glm-4.7"));
	assert.equal(familyForId("deepseek/deepseek-v3.2-exp"), familyForId("DeepSeek-V3.1"));
	assert.notEqual(familyForId("deepseek/deepseek-v3.2-exp"), familyForId("deepseek-v3.2"));
	assert.equal(familyForId("deepseek/deepseek-v4-pro"), "deepseek_v4");
	assert.equal(familyForId("deepseek-ai/DeepSeek-V4-Flash"), "deepseek_v4");
	for (const id of ["", "other/gpt-4o", "openai/gpt-4o-clone", "gpt-50", "gpt-60", "gpt-6x", "gpt-6.3-astra-clone",
		"gpt-6.3-astra:unknown", "other/gpt-6.3-astra", "gpt-5.7-unknown", "gpt-6.", "gpt-7",
		"claude-opus-5-5", "anthropic/claude-fable-5-2",
		"claude-sonnet", "qwen3.5-plus", "x/qwen/qwen3-32b", "openrouter/auto", "~openai/gpt-mini-latest",
		"gpt-4o:unknown", "__proto__", "toString", "constructor"]) assert.equal(familyForId(id), undefined, id);
});
test("DeepSeek deployment aliases and Kimi short names stay scoped to their provider", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "dy-provider-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const probe = (provider, model) => feedbackFor({}, { ...route, provider, model }, dir).status;
	for (const model of ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"])
		assert.equal(probe("deepseek", model), "estimate (deepseek_v4_1: asset missing)");
	assert.equal(probe("deepseek", "deepseek-v4-pro"), "estimate (deepseek_v4: asset missing)");
	assert.equal(probe("openrouter", "deepseek/deepseek-v4-flash"), "estimate (deepseek_v4: asset missing)");
	assert.equal(familyForId("deepseek-v4-flash"), "deepseek_v4");
	assert.equal(familyForId("deepseek-flash"), undefined);
	for (const model of ["deepseek-v4.1-flash-1214", "deepseek-ai/DeepSeek-V4.1-Flash-1214",
		"openrouter/deepseek/deepseek-v4.1-flash-1214:batch"])
		assert.equal(familyForId(model), "deepseek_v4_1");
	for (const model of ["k3", "k3.1-pro"]) {
		assert.equal(probe("kimi-coding", model), "estimate (kimi_k3: asset missing)");
		assert.equal(probe("other", model), "estimate (unmapped ID)");
	}
	const active = { ...route, provider: "deepseek", model: "deepseek-v4-flash" };
	for (const encoding of ["estimate", "deepseek_v4", "cl100k_base"]) {
		const p = feedbackFor({ tokenProfiles: [{ ...active, encoding }] }, active, dir);
		assert.equal(p.status, encoding === "deepseek_v4" ? "estimate (deepseek_v4: asset missing)" : encoding + " (explicit)");
	}
});

test("only the published Kimi models and three Google SDK IDs use the new families", () => {
	for (const [family, models] of [
		["kimi_k3", ["Kimi-K3", "moonshotai/kimi-k3", "Kimi-K3.1-Pro", "openrouter/moonshotai/kimi-k3.1-pro:free"]],
		["gemma4", ["gemini-3.1-pro-preview", "google/gemini-3.1-flash-lite", "google/gemini-3.5-flash:batch"]],
	]) {
		for (const model of models) assert.equal(familyForId(model), family, model);
		assert.deepEqual(normalizeConfig({ tokenProfiles: [{ ...route, encoding: family }] }).warnings, []);
	}
	for (const id of ["k3", "k3.1-pro", "kimi-k3.1-pro-highspeed", "gemini-3.5-flash-lite",
		"gemini-3.1-pro-preview-customtools", "gemini-3.1-flash-lite-preview", "gemini-3-pro-preview",
		"gemini-3.8-flash", "google/gemini-4-neon", "other/gemini-3.5-flash"])
		assert.equal(familyForId(id), undefined, id);
});

test("GPT-5 and GPT-6 share ordinary text encoding across revisions and reviewed variants", () => {
	for (const model of [
		"gpt-5", "gpt-5.12", "gpt-5.7-codex-mini", "gpt-5.4-image-2", "gpt-6", "gpt-6-luna-pro",
		"gpt-6.1-sol", "GPT-6.3-Astra", "openai/gpt-6.2-astra-healthcare", "openrouter/openai/gpt-6.1-terra-pro:batch",
		"gpt-6.3-astra-2026-11-15", "openai/gpt-6.4-sol-2026-12-01:online",
	]) {
		const selected = feedbackFor({}, { ...route, model });
		assert.equal(selected.status, "o200k_base (model ID)", model);
		assert.equal(selected.countText("你好世界！"), 3);
		assert.equal(selected.trustUsage, undefined);
	}
	const sol = { ...route, model: "gpt-6.1-sol" };
	assert.equal(feedbackFor({ tokenProfiles: [{ ...sol, encoding: "estimate" }] }, sol).countText, undefined);
	assert.equal(feedbackFor({ tokenProfiles: [{ ...sol, encoding: "cl100k_base" }] }, sol).countText("你好世界！"), 6);
});
test("Kimi chunks continuous runs and 400k blocks by code point, preserving all text", () => {
	const han = "𠀀".repeat(25_000);
	const spaces = "\u001c".repeat(25_000);
	assert.deepEqual([...kimiPieces(han + "x" + spaces + " ")], [han, "x" + spaces, " "]);
	const first = "a ".repeat(187_499);
	const input = han + "x " + first + "tail";
	assert.deepEqual([...kimiPieces(input)], [han, "x " + first, "tail"]);
	assert.deepEqual([...kimiPieces("a".repeat(25_000) + " 你好")], ["a".repeat(25_000) + " 你好"]);
});

test("ordinary text counts agree with the Python tiktoken reference; usage stays opt-in", () => {
	for (const [model, want] of [["gpt-4o", [3, 9, 7]], ["gpt-4", [3, 14, 7]], ["gpt-oss-120b", [3, 9, 7]], ["text-davinci-003", [4, 19, 7]]]) {
		const selected = feedbackFor({}, { ...route, model });
		assert.equal(selected.trustUsage, undefined);
		assert.deepEqual(["__proto__", "😀你好🍎苹果 and 🐦", "<|endoftext|>"].map(selected.countText), want);
	}
});
test("overrides bind to the exact route; an absent or corrupt offline asset never supplies a count", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "dy-family-"));
	t.after(() => rmSync(dir, {recursive:true, force:true}));
	const match = { ...route, encoding: "cl100k_base", trustUsage: true };
	const result = feedbackFor({ tokenProfiles: [match] }, route, dir);
	assert.equal(result.countText("你好世界！"), 6);
	assert.equal(result.trustUsage(route), true);
	const other = { ...route, provider: "other" };
	assert.equal(result.trustUsage(other), false);
	assert.equal(feedbackFor({tokenProfiles:[match]}, other, dir).countText("你好世界！"), 3);
	assert.equal(feedbackFor({tokenProfiles:[match,match]}, route, dir).countText, undefined);
	assert.equal(feedbackFor({tokenProfiles:[{...route,encoding:"estimate"}]}, route, dir).countText, undefined);
	assert.ok(normalizeConfig({tokenProfiles:[{...route,encoding:"estimate",hardInputTokens:1000}]}).warnings.length);
	const p = { ...route, model: "qwen3.6-27b" };
	const { config, warnings } = normalizeConfig({tokenProfiles:[{...p,encoding:"qwen3_5"}]});
	assert.deepEqual(warnings, []);
	assert.equal(feedbackFor(config, p, dir).countText, undefined);
	mkdirSync(join(dir, "dynamite", "tokenizers"), {recursive:true});
	writeFileSync(join(dir, "dynamite", "tokenizers", assetFor("qwen3_5").sha256 + ".json"), "{}");
	assert.equal(feedbackFor(config, p, dir).countText, undefined);
	assert.match(feedbackFor(config, p, dir).status, /checksum/);
});
