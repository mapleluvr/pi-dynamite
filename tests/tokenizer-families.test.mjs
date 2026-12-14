import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeConfig } from "../src/config.ts";
import { feedbackFor } from "../src/feedback.ts";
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
	for (const id of ["", "other/gpt-4o", "openai/gpt-4o-clone", "gpt-50", "GPT-6.3-Astra",
		"claude-sonnet", "qwen3.5-plus", "x/qwen/qwen3-32b", "openrouter/auto", "~openai/gpt-mini-latest",
		"gpt-4o:unknown", "__proto__", "toString", "constructor"]) assert.equal(familyForId(id), undefined, id);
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
