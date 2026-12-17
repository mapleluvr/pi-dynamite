import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture-session.mjs";
import { writeConfig } from "../src/config.ts";
import { MARKER } from "../src/admission.ts";
import { convertResponsesMessages } from "../node_modules/@earendil-works/pi-ai/dist/api/openai-responses-shared.js";

const route = {
	provider: "openai",
	model: "test",
	api: "openai-responses",
	contextWindow: 18000,
	maxTokens: 12000,
};
function setup() {
	const f = fixture();
	f.host.feedbackModel = route;
	const config = (hard = 15500, images = 4096) =>
		writeConfig(f.agentDir, {
			...f.cfg,
			threshold: { mode: "tokens", tokens: 7800 },
			tokenProfiles: [
				{
					provider: "openai",
					model: "test",
					api: route.api,
					encoding: "o200k_base",
					hardInputTokens: hard,
					imageReserveTokens: images,
				},
			],
		});
	config();
	f.add("user", "TASK");
	const build = () => {
		const messages = f.project();
		return {
			model: "test",
			input: convertResponsesMessages(
				{ ...route, id: "test", input: ["text", "image"] },
				{ messages },
				new Set(["openai"]),
				{ grammarToolInputProperties: new Map([["script", "code"]]) },
			),
		};
	};
	const send = (body = build()) => {
		const out = f.rt.admit(f.host, body, route);
		f.rt.requestFinished(true);
		return out;
	};
	const step = (n, volume = 2000) => {
		const rs = { type: "reasoning", summary: [], id: "rs_" + n, encrypted_content: "blob".repeat(15000) };
		const id = "call_" + n + "|ctc_" + n;
		f.add("assistant", "", {
			...route,
			usage: { output: 120 },
			stopReason: "toolUse",
			content: [
				{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(rs) },
				{ type: "text", text: "first" },
				{ type: "text", text: "second" },
				{ type: "toolCall", id, name: "script", arguments: { code: "text" } },
			],
		});
		f.add("toolResult", " hi".repeat(volume), { toolCallId: id, toolName: "script" });
	};
	return { f, send, build, config, step };
}

function incomplete() {
	const item = { type: "reasoning", id: "rs_lost", summary: [], content: [], encrypted_content: "fragment" };
	return {
		...route, stopReason: "length", rawStopReason: "incomplete.max_output_tokens",
		usage: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
		content: [{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(item) }],
	};
}

test("skip the exact unmetered truncated fragment in projection, never accept it on the wire", t => {
	const { f, send, build, step } = setup();
	t.after(() => f.rt.shutdown());
	step(1, 10);
	const source = incomplete();
	f.add("assistant", "", source);
	f.add("user", "Continue");
	const saved = structuredClone(f.entries);
	const body = build();
	assert.deepEqual(body.input.filter(item => item.type === "reasoning").map(item => item.id), ["rs_1"]);
	const injected = structuredClone(body);
	injected.input.push(JSON.parse(source.content[0].thinkingSignature));
	assert.throws(() => send(injected), e => e.code === "REASONING");
	assert.deepEqual(send(body), body);
	assert.deepEqual(f.entries, saved);
	assert.match(f.rt.info(f.host), /truncated reasoning.*#4/);
	f.reset();
	assert.deepEqual(send(), body);
});

test("keep metered, visible, paired, unconfirmed and modified reasoning under normal replay checks", t => {
	const { f, build, send } = setup();
	t.after(() => f.rt.shutdown());
	f.add("assistant", "", incomplete());
	const entry = f.entries.at(-1);
	for (const change of [
		m => { m.stopReason = "stop"; },
		m => { delete m.rawStopReason; },
		m => { m.usage.input = 1; },
		m => { m.usage.reasoning = 5; },
		m => { delete m.usage; },
		m => { m.content[0].thinking = "keep"; },
		m => { m.content[0].redacted = true; },
		m => { m.content.push({ ...m.content[0] }); },
		m => { m.content.push({ type: "text", text: "partial" }); },
		m => { m.content.push({ type: "toolCall", id: "c|fc_1", name: "script", arguments: { code: "partial" } }); },
		m => {
			const item = JSON.parse(m.content[0].thinkingSignature);
			item.summary.push({ type: "summary_text", text: "keep" });
			m.content[0].thinkingSignature = JSON.stringify(item);
		},
	]) {
		entry.message = { role: "assistant", ...incomplete() };
		change(entry.message);
		const body = build();
		assert(body.input.some(item => item.id === "rs_lost"), String(change));
		assert.throws(() => send(body), e => e.code === "REASONING");
	}
	entry.message = { role: "assistant", ...incomplete() };
	entry.message.usage.output = 40;
	const metered = build();
	assert(metered.input.some(item => item.id === "rs_lost"));
	assert.deepEqual(send(metered), metered);
	// The hook's loose alignment deliberately ignores usage and opaque signatures.
	const incoming = structuredClone(f.entries.map(e => e.message));
	incoming.at(-1).usage.output = 0;
	assert.deepEqual(f.rt.onContext(incoming, f.host).at(-1), incoming.at(-1));
	entry.message.usage.output = 0;
	incoming.at(-1).content[0].thinkingSignature = incoming.at(-1).content[0].thinkingSignature.replace("fragment", "other");
	assert.deepEqual(f.rt.onContext(incoming, f.host).at(-1), incoming.at(-1));
	f.host.toContextMessages = e => e === entry ? [incoming.at(-1)] : [e.message];
	assert.deepEqual(f.rt.onContext(incoming, f.host).at(-1), incoming.at(-1));
});

test("signed Responses, multiple text blocks and grammar calls remain stable across cut and restart", (t) => {
	const { f, send, build, step } = setup();
	t.after(() => f.rt.shutdown());
	send();
	for (let i = 0; i < 5; i++) step(i);
	const body = build();
	assert(body.input.some((i) => i.type === "custom_tool_call"));
	assert.deepEqual(send(body), body);
	assert(f.rt.lastEstimate > 10000 && f.rt.lastEstimate < 14000);
	for (let i = 5; i < 8; i++) step(i);
	const cut = send();
	assert(JSON.stringify(cut).includes(MARKER));
	assert(cut.input.some((i) => i.id === "rs_7") && !cut.input.some((i) => i.id === "rs_0"));
	f.reset();
	assert.deepEqual(send(), cut);
});
test("opaque surcharges pause for confirmation, never force a cut; reject an unbound signature", (t) => {
	const { f, send, build, step, config } = setup();
	t.after(() => f.rt.shutdown());
	send();
	step(1, 200);
	const body = build();
	const altered = structuredClone(body);
	altered.input.find((i) => i.type === "reasoning").encrypted_content = "foreign";
	assert.throws(() => send(altered), /signature/i);
	f.add("user", "", { content: [{ type: "image", mimeType: "image/png", data: "AA==" }] });
	const image = build();
	assert.deepEqual(send(image), image);
	assert(f.rt.lastEstimate > 4096);
	config(3000);
	assert.throws(() => send(), /ctx-takeover/);
	config(16000, undefined);
	const largeOutput = { ...build(), max_output_tokens: 15000 };
	assert.deepEqual(send(largeOutput), largeOutput);
});
