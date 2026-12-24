import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { fixture } from "./fixture-session.mjs";
import { assetFor } from "../src/tokenizer-families.ts";
import { routePolicy } from "../src/admission.ts";
import { routeDetails } from "../src/tokenizer-ui.ts";
import { feedbackFor } from "../src/feedback.ts";
import { occupancy, sizingFor } from "../src/occupancy.ts";
import { materialCounter } from "../src/material.ts";
import { geminiSignature, signedAppend } from "../src/gemini-wire.ts";

const route = { provider: "proxy", model: "gemini-4-neon", api: "google-generative-ai", contextWindow: 1048576 };
const signature = "Zml4dHVyZQ==";
const user = (text, ...parts) => ({ role: "user", content: [{ type: "text", text }, ...parts] });
const usage = (input, output = 100, reasoning = 80) => ({
	input, output, reasoning, cacheRead: 0, cacheWrite: 0, totalTokens: input + output,
});
const call = { type: "toolCall", id: "c", name: "read", arguments: {}, thoughtSignature: signature };
const response = (input, timestamp = 1) => ({
	...route, timestamp, role: "assistant", stopReason: "toolUse", usage: usage(input), content: [call],
});
function image(w = 1440, h = 900) {
	const buf = Buffer.from("89504e470d0a1a0a0000000d494844520000000000000000080200000000000000", "hex");
	buf.writeUInt32BE(w, 16);
	buf.writeUInt32BE(h, 20);
	return { type: "image", data: buf.toString("base64"), mimeType: "image/png" };
}

test("Google native 4 routes offer the shared estimator, never a guessed encoder for History Cut", () => {
	for (const model of ["gemini-4-carbon", "google/gemini-4-neon", "gemini-4-argon"]) {
		const active = { ...route, model };
		const p = routePolicy({}, active, import.meta.dirname);
		assert.equal(p.family, "gemma4");
		assert.equal(p.issue, "asset missing");
		assert.equal(p.countText, undefined);
		assert.match(routeDetails(active, p), /ctx-tokenizer/);
		assert.match(routeDetails(active, p), /1,120/);
	}
	for (const other of [{ model: "gemini-4-carbon-clone" }, { model: "other/gemini-4-neon" }])
		assert.equal(feedbackFor({}, { ...route, ...other }).family, undefined);
	assert.equal(feedbackFor({ tokenProfiles: [{ ...route, encoding: "estimate" }] }, route).family, undefined);
	assert.equal(feedbackFor({}, { ...route, model: "gemini-3.5-flash" }).family, "gemma4");
});

if (process.env.DY_TEST_TOKENIZERS) test("verified Gemma 4 vocabulary estimates working text without changing admission", () => {
	const dir = dirname(dirname(process.env.DY_TEST_TOKENIZERS));
	const raw = feedbackFor({}, { ...route, model: "gemini-3.5-flash" }, dir);
	const proxy = feedbackFor({}, route, dir);
	const s = "int x=314;你好!\\n".repeat(400);
	assert.equal(raw.countText(s), 4000);
	assert.equal(proxy.countText(s), 3880);
	const policy = routePolicy({}, route, dir);
	assert.equal(policy.countText, undefined);
	assert.match(routeDetails(route, policy), /0\.97/);
	assert.equal(routePolicy({ tokenProfiles: [{ ...route, encoding: "gemma4" }] }, route, dir).countText(s), 4000);
});

test("same-model Google signatures count one accepted output, including parallel calls and thoughts", () => {
	const n = materialCounter(route, s => s.length);
	const accepted = { output: { total: 100, reasoning: 80 } };
	for (const signed of [call, { type: "text", text: "hi", textSignature: signature },
		{ type: "thinking", thinking: "recap", thinkingSignature: signature }]) {
		const m = { ...response(1), content: [signed, { ...call, id: "b", thoughtSignature: undefined }] };
		assert.equal(n(m, accepted), 100);
		assert.ok(n(m) < 50);
		assert.ok(n({ ...m, provider: "other" }, accepted) < 50);
	}
	assert.equal(n({ ...response(1), content: [call, { ...call, id: "b" }] }, accepted), 100);
	assert.ok(n({ ...response(1), content: [{ ...call, thoughtSignature: "invalid!" }] }, accepted) < 50);
});

test("a Google dummy call signature cannot carry prior output or teach the image meter", () => {
	const n = materialCounter(route, s => s.length);
	const dummy = "skip_thought_signature_validator";
	const msg = { ...response(1), content: [{ ...call, thoughtSignature: dummy }] };
	const sample = { output: { total: 4000, reasoning: 3987 } };
	assert.equal(n(msg, sample), 13);
	assert.equal(geminiSignature(msg), undefined);
	const row = { role: "model", parts: [{ functionCall: { name: "read", args: {} }, thoughtSignature: dummy }] };
	assert.equal(signedAppend(route.api, [row], [dummy]).carried, false);
	assert.equal(signedAppend(route.api, [row], [signature]).carried, false);
});

test("Gemini media working estimate is separate from per-image admission allowance", () => {
	const config = { tokenProfiles: [{ ...route, imageReserveTokens: 5000 }] };
	const sizing = sizingFor(config, { feedbackModel: route }, import.meta.dirname);
	assert.equal(routePolicy(config, route).images, 5000);
	assert.equal(sizing.weight(user("a", image(), image())) - sizing.weight(user("a")), 2240);
	assert.equal(sizing.weight(user("a", image(384, 384))) - sizing.weight(user("a")), 258);
	assert.equal(sizing.weight(user("a", image(385, 385))) - sizing.weight(user("a")), 1120);
});

if (process.env.DY_TEST_TOKENIZERS) test("search and expand budget the actual estimated envelope", t => {
	const f = fixture();
	t.after(() => {
		f.rt.shutdown();
		rmSync(f.agentDir, { recursive: true, force: true });
	});
	const file = assetFor("gemma4").sha256 + ".json";
	const dir = join(f.agentDir, "dynamite", "tokenizers");
	mkdirSync(dir, { recursive: true });
	copyFileSync(join(process.env.DY_TEST_TOKENIZERS, file), join(dir, file));
	f.host.feedbackModel = route;
	f.add("user", "evidence 你好世界 ".repeat(500));
	const reader = f.rt.reader(f.host);
	const proxy = feedbackFor({}, route, f.agentDir);
	for (const page of [
		reader.expand({ tag: 1, tokenLimit: 512 }),
		reader.search({ query: "evidence", mode: "exact", tokenLimit: 512 }),
		f.rt.history(f.host, "status", undefined, undefined, 512),
		f.rt.history(f.host, "preview", undefined, undefined, 512),
	]) {
		assert.equal(page.estimated, true);
		assert.equal(page.tokenCount, proxy.countText(JSON.stringify(page)));
		assert.ok(page.tokenCount <= 512);
	}
});

// Rebuild from serialized receipts on every request, as on reopen. Inject a
// known text counter so the tests are independent of the optional vocabulary.
function stream(active = route, wire = contents => ({ contents })) {
	const view = { feedbackModel: active, endpoint: "https://test.invalid", usage: () => undefined };
	const sizing = sizingFor({}, view, import.meta.dirname);
	sizing.profile = { countText: s => s.length, family: "gemma4", status: "fixture" };
	sizing.count = s => s.length;
	sizing.weight = materialCounter(active, sizing.count);
	const records = [], messages = [], owners = [], contents = [], visible = [], byId = new Map();
	function add(m) {
		const id = String(messages.length);
		byId.set(id, { parentId: owners.at(-1)?.[0] ?? null, message: m });
		visible.push({ entryId: id, ordinal: messages.length + 1, messages: [m] });
		messages.push(m);
		owners.push([id]);
		contents.push({ role: m.role === "assistant" ? "model" : "user", parts: m.content.map(p =>
			p.type === "image" ? { inlineData: { data: p.data, mimeType: p.mimeType } } :
			p.type === "toolCall" ? { functionCall: { name: p.name, args: p.arguments }, thoughtSignature: p.thoughtSignature } :
			{ text: p.text }) });
	}
	const read = () => occupancy(view, { visible, byId, state: {}, ordinals: new Map(visible.map(e => [e.entryId, e.ordinal])) }, sizing,
		{ messages, owners, omittedEntries: [], toolSlots: new Map() }, records, true);
	function finish(input, extra = {}) {
		const m = { ...response(input, messages.length), ...active, ...extra };
		const meter = read().prepare(messages)(wire(contents, messages))(m);
		if (!meter) return;
		records.push({ type: "admission", outcome: "sent", atHostEntryId: owners.at(-1)[0],
			meter: JSON.parse(JSON.stringify(meter)) });
		add(m);
		return meter;
	}
	function batch(n = 1) {
		const before = read().tokens;
		add({ role: "toolResult", timestamp: messages.length, toolCallId: "c", toolName: "read",
			content: [{ type: "text", text: "x" }, ...Array.from({ length: n }, () => image())] });
		return read().tokens - before - 12;
	}
	add(user("x".repeat(19991)));
	return { read, finish, batch, records, contents, messages, view, add };
}

test("Anthropic signed thinking and nested images survive a moving cache marker, never a changed payload", () => {
	const active = { ...route, api: "anthropic-messages" };
	for (const event of ["cache", "missing", "different", "wrong-slot", "tool-input", "rewrite"]) {
		const s = stream(active, (_, messages) => {
			const prefix = { role: "user", content: "task" };
			if (messages.length === 1) return { messages: [{ ...prefix, content: [
				{ type: "text", text: "task", cache_control: { type: "ephemeral" } },
			] }] };
			const thinking = { type: "thinking", thinking: "notes", signature };
			if (event === "missing") delete thinking.signature;
			if (event === "different") thinking.thinking = "other";
			if (event === "rewrite") prefix.content = "changed";
			const pictures = messages[2].content.slice(1).map(p => ({ type: "image", source: { type: "base64", data: p.data } }));
			const tool = { type: "tool_use", input: { content: pictures, thinking } };
			return { messages: [prefix, { role: "assistant", content: event === "wrong-slot" ? [tool] : [thinking, tool] },
				{ role: "user", content: [{ type: "tool_result", content: event === "tool-input" ? [] : pictures,
					cache_control: { type: "ephemeral" } }] }] };
		});
		s.finish(20000, { content: [{ type: "thinking", thinking: "notes", thinkingSignature: signature },
			{ ...call, thoughtSignature: undefined }] });
		assert.equal(s.read().tokens, 20100);
		s.batch(3);
		const receipt = s.finish(21792);
		assert.equal(receipt.gemini.media.recent.length, event === "cache" ? 1 : 0, event);
		assert.equal(s.batch(), event === "cache" ? 560 : 1120, event);
	}
});

test("a partial replay of encrypted Responses reasoning cannot teach an image tier", () => {
	const active = { ...route, api: "openai-responses" };
	const reasoning = ["first", "second"].map(id => ({ type: "reasoning", id, encrypted_content: "cipher-" + id }));
	for (const keep of [1, 2]) {
		const s = stream(active, (_, messages) => {
			const input = [{ role: "user", content: "task" }];
			if (messages.length > 1) input.push(...reasoning.slice(0, keep),
				{ type: "function_call_output", output: messages[2].content.slice(1).map(() => ({ type: "input_image" })) });
			return { input };
		});
		s.finish(20000, { content: reasoning.map(item => ({ type: "thinking", thinkingSignature: JSON.stringify(item) })) });
		assert.equal(s.read().tokens, 20100);
		s.batch(3);
		s.finish(21792);
		assert.equal(s.batch(), keep === 2 ? 560 : 1120);
	}
});

test("Google-only markers and Chat reasoning field names never carry a signed Gemini output across APIs", () => {
	for (const api of ["anthropic-messages", "openai-completions", "openai-responses"]) {
		const active = { ...route, api };
		const n = materialCounter(active, s => s.length);
		const parts = api === "openai-completions" ? [{ type: "thinking", thinking: "ok", thinkingSignature: "reasoning_content" }]
			: [call, { type: "text", text: "done", textSignature: signature }];
		assert.ok(n({ ...response(1), ...active, content: parts }, { output: { total: 800 } }) < 100);
	}
});

test("pending images use a provisional then confirmed budget without repricing the prefix", () => {
	const s = stream();
	s.finish(20000);
	assert.equal(s.read().tokens, 20100);
	assert.equal(s.batch(3), 3360);
	s.finish(21792);
	assert.equal(s.read().tokens, 21892);
	assert.equal(s.batch(2), 1120);
	s.finish(23024);
	assert.equal(s.read().tokens, 23124);
	assert.equal(s.batch(), 560);
	const before = s.read().tokens;
	assert.equal(s.finish(0, { stopReason: "error" }), undefined);
	assert.equal(s.read().tokens, before);
	assert.equal(s.records.length, 3);
	s.view.feedbackScope = "new tools";
	assert.equal(s.read().state, "learning");
	assert.equal(s.batch(), 1120);
});

test("anomalies, rewrites and a changed wire template cannot teach an image tier", () => {
	for (const event of ["spike", "rewrite", "malformed", "wire", "clip", "lost-signature", "mismatched-count"]) {
		const s = stream();
		s.finish(20000);
		s.batch(event === "clip" ? 1 : 3);
		if (event === "rewrite") s.contents[0].parts[0].text = "different";
		if (event === "wire") s.records[0].meter.wire = "different";
		if (event === "lost-signature") delete s.contents[1].parts[0].thoughtSignature;
		if (event === "mismatched-count") s.contents.at(-1).parts.pop();
		s.finish(event === "spike" ? 21792 + 80000 : event === "clip" ? 20112 + 1557 : 21792,
			event === "malformed" ? { usage: { ...usage(21792), totalTokens: 1 } } : {});
		assert.equal(s.batch(), 1120, event);
	}
});

test("signed final answers retain usage only for unchanged text, including the last paragraph", () => {
	const s = stream();
	s.finish(20000, { stopReason: "stop", content: [
		{ type: "thinking", thinking: "notes", thinkingSignature: signature },
		{ type: "text", text: "done" },
	] });
	const m = s.messages[1];
	assert.equal(s.read().tokens, 20100);
	s.messages[1] = { ...m, content: [m.content[0], { type: "text", text: "done\n\n[#2]" }] };
	assert.ok(s.read().tokens < 20050);
	s.messages[1] = { ...m, content: [m.content[0], { type: "text", text: "replacement" }] };
	assert.ok(s.read().tokens < 20050);
});

test("a possible old-turn reasoning drop cannot be learned as an image tier", () => {
	const s = stream();
	s.finish(20000, { usage: usage(20000, 2260, 2240) });
	s.add(user("more"));
	s.finish(22273);
	assert.equal(s.batch(4), 4480);
	const receipt = s.finish(22273 + 100 + 12 + 4480 - 2240);
	assert.equal(receipt.gemini.possibleReasoningDrop, 2240);
	assert.equal(receipt.calibration.raw, false);
	assert.equal(s.batch(), 1120);
});

test("a large prompt jump matching a tier cannot validate its own false anchor", () => {
	const s = stream();
	s.finish(20000);
	s.batch(22);
	const receipt = s.finish(20112 + 22 * 1120 - 12293);
	assert.equal(receipt.calibration.raw, false);
	assert.equal(receipt.gemini.media.recent.length, 0);
	assert.equal(s.batch(), 1120);
});

test("a plausible input cannot license grossly inflated visible output", () => {
	const s = stream();
	const receipt = s.finish(20000, { usage: usage(20000, 80000, 100) });
	assert.ok(s.read().tokens < 21000);
	assert.equal(receipt.calibration.raw, false);
});

test("six-image batches can move to ULTRA_HIGH without teaching from an implausible jump", () => {
	const s = stream();
	s.finish(20000);
	for (let i = 1; i <= 2; i++) {
		s.batch(6);
		const meter = s.finish(20000 + i * (112 + 6 * 2240));
		assert.equal(meter.calibration.raw, true);
	}
	assert.equal(s.records.at(-1).meter.gemini.media.tier, 2240);
	assert.equal(s.batch(), 2240);
});

test("a missing reasoning breakdown still checks a grossly inflated signed output", () => {
	const s = stream();
	const meter = s.finish(20000, { usage: usage(20000, 80000, 0) });
	assert.equal(meter.calibration.raw, false);
	assert.ok(s.read().tokens < 21000);
});

test("a verified prefix rewrite permits a fresh comparison after old unmetered material leaves", () => {
	const s = stream();
	for (let i = 0; i < 4; i++) {
		if (i) s.batch(0);
		s.finish(24000 + i * 112);
	}
	assert.equal(s.read().state, "aligned");
	s.messages[0].content[0].text = "short";
	s.contents[0].parts[0].text = "short";
	for (let i = 0; i < 5; i++) {
		s.batch(0);
		s.finish(s.read().material + 100);
	}
	assert.equal(s.read().state, "aligned");
	assert.equal(s.read().tokens, s.read().material + 100);
});

test("after a rewrite, a forecast above reality cannot block recovery on small appends", () => {
	const s = stream();
	s.finish(20000);
	s.batch(0);
	s.finish(20112);
	s.batch(0);
	s.finish(7000);
	s.messages[0].content[0].text += ".";
	s.contents[0].parts[0].text += ".";
	for (let i = 0; i < 5; i++) {
		s.batch(0);
		s.finish(s.read().material - 800);
	}
	assert.equal(s.read().state, "aligned");
	assert.equal(s.read().tokens, s.read().material - 800);
});

test("small rewrites can carry a corroborated offset but a large drop cannot rebase it", () => {
	const s = stream();
	for (let i = 0; i < 5; i++) {
		if (i) s.batch(0);
		s.finish(24000 + i * 112);
	}
	for (let i = 0; i < 5; i++) {
		s.messages[0].content[0].text += ".";
		s.contents[0].parts[0].text += ".";
		s.batch(0);
		const input = s.read().material + 4000;
		const meter = s.finish(i === 1 ? input - 12000 : input);
		if (i === 1) assert.equal(meter.calibration.raw, false);
		assert.ok(Math.abs(meter.calibration.input - input) < 100);
	}
});

test("all four budgets track controlled changes without repricing a previous batch", () => {
	const s = stream();
	let input = 20000;
	s.finish(input);
	for (const tier of [280, 560, 1120, 2240, 280]) {
		for (let i = 0; i < 2; i++) {
			s.batch(2);
			input += 112 + tier * 2;
			s.finish(input);
			assert.equal(s.read().tokens, input + 100);
		}
		assert.equal(s.records.at(-1).meter.gemini.media.tier, tier);
	}
	const old = s.messages[2];
	assert.equal(s.read().weight(old), 12 + 2 * 280);
	assert.equal(s.read().weight(s.messages[8]), 12 + 2 * 560);
	assert.equal(s.read().weight(s.messages[16]), 12 + 2 * 2240);
});

test("a credible append can calibrate an older approximate prefix; one drop does not replace it", () => {
	const s = stream();
	s.finish(24000);
	for (let i = 1; i <= 5; i++) {
		s.batch(0);
		s.finish(24000 + i * 112);
	}
	assert.equal(s.read().state, "aligned");
	assert.equal(s.read().accepted, 24560);
	s.batch(0);
	s.finish(24672 - 12293);
	assert.equal(s.read().state, "watch");
	assert.ok(Math.abs(s.read().tokens - 24772) < 150);
});
