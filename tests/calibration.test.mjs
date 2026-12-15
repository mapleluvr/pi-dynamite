import test from "node:test";
import assert from "node:assert/strict";
import { observe, predict } from "../src/calibration.ts";
import { materialCounter, outputWitness } from "../src/material.ts";
import { feedbackFor } from "../src/feedback.ts";

function sample(input, output = 100, reasoning = 0, cacheRead = 0) {
	return { input: input - cacheRead, output, cacheRead, cacheWrite: 0, reasoning, totalTokens: input + output };
}

test("output-only scale needs independent input/cache corroboration, can switch on successive replies", () => {
	let state = observe(undefined, 149470, sample(149288));
	assert.equal(predict(state, 151777), 151595);
	state = observe(state, 151777, sample(288004, 118, 15), 54);
	assert.equal(state.state, "calibrated");
	assert.equal(state.gain, 1.9);
	assert.equal(state.input, 151581);
	assert.equal(state.raw, false);
	state = observe(state, 92832, sample(178365, 669, 55, 82445), 323);
	assert.equal(state.input, 93876);
	assert.equal(predict(state, 93822), 94866);
	state = observe(state, 93822, sample(95119));
	assert.equal(state.gain, 1);
	assert.equal(state.input, 95119);
	assert.equal(observe(state, 150000, sample(288004, 118, 15, 1), 54).state, "watch");
	assert.equal(observe(state, 200000, sample(288004, 118, 15), 54).state, "watch");
});

test("an offset supported by good observations survives outliers; repeated distortions isolate, then recover", () => {
	let state;
	for (let i = 1; i <= 8; i++) state = observe(state, i * 1000, sample(i * 1000 + 600));
	assert.equal(state.state, "aligned");
	for (const i of [9, 10, 11]) {
		state = observe(state, i * 1000, sample(i * 1000 + (i % 2 ? 74000 : 38000)));
		assert.equal(predict(state, 14000), 14600);
	}
	assert.equal(state.state, "untrusted");
	for (let i = 12; i < 18; i++) state = observe(state, i * 1000, sample(i * 1000 + 600));
	assert.equal(state.state, "aligned");
	assert.equal(state.input, 17600);
	assert.ok(state.errors.length <= 24);
});

test("steady input-only skew cannot ratchet a trusted anchor up indefinitely", () => {
	let state;
	for (let i = 1; i <= 48; i++) state = observe(state, i * 2000, sample(i * 2240));
	assert.equal(state.state, "calibrated");
	assert.equal(state.gain, 1.12);
	assert.equal(predict(state, 98000), 98000);
	assert.equal(state.raw, false);
});

test("only a stable residual can learn a large tool-template offset, and it cannot drift after learning", () => {
	let state;
	for (let i = 0; i < 5; i++) {
		const x = 145000 + 2000 * i;
		state = observe(state, x, sample(x - 14500), undefined, 59000);
		if (!i) assert.equal(state.input, x);
	}
	assert.equal(state.state, "aligned");
	assert.equal(predict(state, 170000), 155500);
	for (let i = 0; i < 8; i++) state = observe(state, 170000 + i, sample(170000 + i), undefined, 59000);
	assert.equal(state.state, "untrusted");
	assert.equal(predict(state, 170000), 155500);
});

test("a moving tool-template residual must eventually be quarantined", () => {
	let state;
	for (let i = 0; i < 7; i++)
		state = observe(state, 150000 + i, sample((i % 2 ? 140000 : 159000) + i), undefined, 60000);
	assert.equal(state.state, "untrusted");
	assert.equal(state.input, state.local);
});

test("a constant extra 45000 cannot be learned even with a large system prompt", () => {
	let state;
	for (let i = 1; i <= 24; i++) {
		const x = 70000 + 1000 * i;
		state = observe(state, x, sample(x + 45000), undefined, 60000);
	}
	assert.equal(state.state, "untrusted");
	assert.equal(predict(state, 98000), 98000);
});

const route = { provider: "other", model: "gpt-6.3-astra", api: "openai-responses" };
const profile = feedbackFor({}, route);
test("output witness recognizes native Responses codemode and refuses unrelated shapes", () => {
	const message = {
		...route,
		role: "assistant",
		content: [{ type: "toolCall", name: "codemode", id: "call|ctc_1", arguments: { code: "hello" } }],
		usage: sample(500, 100, 86),
	};
	assert.equal(outputWitness(message, profile), 14);
	assert.equal(outputWitness({ ...message, api: "anthropic-messages" }, profile), undefined);
	assert.equal(outputWitness({ ...message, content: [...message.content, ...message.content] }, profile), undefined);
});

test("an unconfirmed tool offset cannot admit raw output through a signed thinking block", () => {
	const usage = sample(45000, 120000, 119990);
	const pending = observe(undefined, 50000, usage, undefined, 30000);
	assert.equal(pending.state, "learning");
	assert.equal(pending.raw, false);
	const measure = materialCounter(route, profile.countText);
	const message = {
		...route,
		role: "assistant",
		usage,
		content: [{ type: "thinking", thinking: "visible", thinkingSignature: "opaque" }],
	};
	assert.equal(measure(message, pending), 1);
});

test("pixel dimensions are counted per image, including multiple images and conservative fallback", () => {
	const png = (w, h) => {
		const buf = Buffer.from("89504e470d0a1a0a0000000d494844520000000000000000080200000000000000", "hex");
		buf.writeUInt32BE(w, 16);
		buf.writeUInt32BE(h, 20);
		return { type: "image", mimeType: "image/png", data: buf.toString("base64") };
	};
	const n = materialCounter(route, profile.countText);
	const tokens = (...content) => n({ role: "toolResult", content }) - n({ role: "toolResult", content: [] });
	assert.equal(tokens(png(1280, 800), png(1280, 800)), 2402);
	assert.equal(tokens(...Array(4).fill(png(3840, 2160))), 39172);
	assert.equal(tokens({ ...png(1, 1), data: "broken" }), 8192);
	assert.equal(tokens(png(0, 1)), 8192);
	assert.equal(tokens(png(4294967295, 4294967295)), 8192);
	assert.equal(n({ role: "assistant", stopReason: "error", content: [] }), 0);
});
