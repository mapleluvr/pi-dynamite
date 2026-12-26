import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture-session.mjs";
import { createReduceTool } from "../src/tool.ts";
import { parseTags } from "../src/tags.ts";
import { writeConfig } from "../src/config.ts";
import { MARKER, routePolicy } from "../src/admission.ts";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
const chat = "openai-completions",
	responses = "openai-responses",
	codex = "openai-codex-responses",
	claude = "anthropic-messages",
	google = "google-generative-ai";
const apis = [responses, chat, codex, claude, google];
const image = { type: "image", mimeType: "image/png", data: "QUJD" };
const text = (text) => ({ type: "text", text });
const fakeKey =
	"local." +
	Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "mock" } })).toString(
		"base64url",
	) +
	".fixture";
const model = (api, id) => ({
	api,
	provider: api === codex ? "openai-codex" : api === google ? "google" : api === claude ? "anthropic" : "openai",
	model: id ?? (api === google ? "gemini-3-pro" : "test"),
	baseUrl: "http://127.0.0.1:1",
	contextWindow: 32768,
	maxTokens: 2048,
});
async function build(route, messages, compat = {}, sdk = route.api) {
	const { stream } = await import("@earendil-works/pi-ai/api/" + sdk);
	let payload;
	const result = await stream(
		{ ...route, id: route.model, input: ["text", "image"], reasoning: true, compat },
		{ messages: [{ role: "system", content: [text("RULE_572")], timestamp: 0 }, ...convertToLlm(messages)] },
		{
			transport: "sse",
			...(compat.supportsMidConvoEffort ? { reasoningEffort: "high", effort: "high" } : {}),
			apiKey: fakeKey,
			maxRetries: 0,
			fetch() {
				throw Error("must not use network");
			},
			onPayload(body) {
				payload = body;
				throw Error("local capture");
			},
		},
	).result();
	assert(payload, result.errorMessage);
	return payload;
}
const history = (p) => p.messages ?? p.input ?? p.contents;

for (const api of [responses, codex]) {
	test(api + ": a reversible opt-in edits only one native step; restoring defaults restores the items", async t => {
		const { f, send, wire, append, route } = run(t, api, "gpt-6.3-astra");
		const policy = reasoningReplay => writeConfig(f.agentDir, {
			...f.cfg, protectedTail: { steps: 1, tokens: 1 },
			tokenProfiles: [{ ...route, reasoningReplay }],
		});
		policy();
		for (let i = 0; i < 4; i++) {
			append(i, { same: true });
			const m = f.entries.at(-3).message;
			m.content.unshift({ type: "thinking", thinking: "work", thinkingSignature: JSON.stringify({
				type: "reasoning", id: "rs_" + i, encrypted_content: "secret_" + i, summary: [],
			}) });
		}
		const mark = ordinal => f.rt.reduce([{ kind: "reasoning", ordinal }], "user", f.host);
		assert.equal(mark(2).accepted.length, 0);
		const before = send(await wire());
		policy("selective");
		assert.equal(mark(2).accepted.length, 1);
		assert.equal(mark(11).protectedLabels.length, 1);
		assert(f.rt.flush(f.host).ok);
		const after = send(await wire());
		assert.deepEqual(after.input, before.input.filter(b => b.id !== "rs_0"));
		policy();
		assert.deepEqual(send(await wire()).input, before.input);
		policy("current_turn");
		const current = send(await wire());
		assert.equal(current.reasoning.context, "current_turn");
		assert.deepEqual(current.input, before.input);
		policy();
		assert.equal(f.rt.reduce([{ kind: "message", ordinal: 5 }], "user", f.host).accepted.length, 1);
		assert(f.rt.flush(f.host).ok);
		assert(send(await wire()).input.some(b => b.id === "rs_1"));

		// A message mark leaves the required reasoning paired. Selective
		// removal is a separate intent, regardless of the order of the marks.
		policy("selective");
		assert.equal(mark(5).accepted.length, 1);
		assert.equal(mark(8).protectedLabels.length, 1);
		append(4, { same: true }); // #8 is now outside the two-step floor.
		policy();
		assert.equal(f.rt.flush(f.host).ok, false);
		assert(send(await wire()).input.some(b => b.id === "rs_1"));
		assert.equal(f.rt.reduce([{ kind: "message", ordinal: 8 }], "user", f.host).accepted.length, 1);
		assert(f.rt.flush(f.host).ok);
		assert.equal(f.rt.status(f.host).queue.count, 3); // #5, #8 suspended; #11 protected.
		policy("selective");
		assert(f.rt.flush(f.host).ok);
		assert.equal(f.rt.status(f.host).queue.count, 1);
		const combined = send(await wire()).input;
		assert.deepEqual(combined.filter(b => b.type === "reasoning").map(b => b.id), ["rs_3"]);
		policy();
		assert.equal(send(await wire()).input.filter(b => b.type === "reasoning").length, 4);
	});
}
function run(t, api, id, customApi) {
	const f = fixture(),
		route = model(api, id);
	if (customApi) route.api = customApi;
	t.after(() => f.rt.shutdown());
	f.host.feedbackModel = route;
	const config = (target = 5400, hard = 29000) =>
		writeConfig(f.agentDir, {
			...f.cfg,
			threshold: { mode: "tokens", tokens: target },
			tokenProfiles: [
				{
					...route,
					encoding: "o200k_base",
					trustReasoningOutput: true,
					hardInputTokens: hard,
					imageReserveTokens: 512,
				},
			],
		});
	config();
	f.add("user", "TASK_572");
	const append = (n, { same = false, img = false, orphan = false, collision = false, reverse = true } = {}) => {
		const origin = same ? route : model(api === chat ? responses : chat, "previous");
		const key = "call:" + n + "." + (api === chat ? "a".repeat(55) : "origin");
		const calls = [0, 1].map((i) => ({
			type: "toolCall",
			name: "read",
			id: same
				? "id_" + n + "_" + i
				: collision
					? "clash" + (i ? ":" : ".") + "1"
					: key + i + (api === chat ? "|fc_" + i : ""),
			arguments: { path: "path" + n + "-" + i },
		}));
		f.add("assistant", "", {
			...origin,
			usage: { output: 80 },
			stopReason: "toolUse",
			content: [
				...(!same ? [{ type: "thinking", thinking: "PRIVATE_FOREIGN", thinkingSignature: "opaque" }] : []),
				{ ...text("step-" + n), ...(!same ? { textSignature: "foreign-sig" } : {}) },
				...calls,
			],
		});
		for (const i of reverse ? [1, 0] : [0, 1])
			if (!orphan || i === 0)
				f.add("toolResult", "", {
					content: [text("EVIDENCE_" + n + "_" + i + " hi".repeat(650)), ...(i === 0 && img ? [image] : [])],
					toolName: "read",
					toolCallId: calls[i].id,
					isError: false,
				});
	};
	const wire = (compat) => build(route, f.project(), compat, customApi ? api : route.api);
	const send = (body) => {
		const v = f.rt.admit(f.host, body, route);
		f.rt.requestFinished(true);
		return v;
	};
	return { f, route, wire, send, append, config };
}
test("AnyRouter Neon CC: admit the original signed blocks before and after the first tool", async t => {
	const { f, route, send, config } = run(t, claude, "gemini-4-neon-cc-format");
	route.provider = "AnyRouter";
	config();
	const reply = {
		...route, usage: { output: 24 }, stopReason: "stop", content: [
			{ type: "thinking", thinking: "", thinkingSignature: "opaque" },
			text("PONG\n\n[#33]"),
		],
	};
	// Sibling replies consume real ordinals without being part of this request.
	for (let i = 0; i < 30; i++) f.add("assistant", "elsewhere");
	f.add("assistant", "", reply);
	f.entries[31].parentId = "e1";
	f.add("user", "follow up");
	f.host.contextEntries = () => [f.entries[0], ...f.entries.slice(31)];
	const transmit = async () => send(await build(route, f.rt.onContext(f.host.contextEntries().map(e => e.message), f.host)));
	const plain = await transmit();
	assert.deepEqual(plain.messages[1].content, [
		{ type: "thinking", thinking: "", signature: "opaque" }, text("PONG\n\n[#33]"),
	]);
	assert.match(JSON.stringify(plain.messages[2]), /\[#33\] \[prev assistant: #32; trailing #33 is stale\] follow up/);
	const call = { type: "toolCall", id: "tool_34", name: "read", arguments: { path: "unchanged" } };
	f.add("assistant", "", { ...route, usage: { output: 36 }, stopReason: "toolUse",
		content: [{ ...reply.content[0], thinkingSignature: "tool-sig" }, call] });
	f.add("toolResult", "evidence", { toolName: "read", toolCallId: call.id, isError: false });
	const next = await transmit();
	assert.deepEqual(next.messages[1], plain.messages[1]);
	assert.equal(next.messages[2].content[0].text, plain.messages[2].content[0].text);
	assert.deepEqual(next.messages[3].content.at(-1), { type: "tool_use", id: call.id, name: call.name, input: call.arguments });
	const receipt = next.messages[4].content[0];
	assert.equal(receipt.tool_use_id, call.id);
	assert.match(JSON.stringify(receipt), /\[#35\] \[call #34\] evidence/);
	f.reset();
	assert.deepEqual(await transmit(), next);
});

test("AnyRouter Neon CC: an Assistant mark cannot detach signed thinking from live parallel tools", async t => {
	const { f, route, wire, send, append, config } = run(t, claude, "gemini-4-neon-cc-format");
	route.provider = "AnyRouter";
	config();
	append(0, { same: true });
	const assistant = f.entries[1].message;
	assistant.content.unshift({ type: "thinking", thinking: "", thinkingSignature: "empty-but-signed" });
	const first = assistant.content[2];
	first.name = f.entries[3].message.toolName = "ctx_reduce";
	first.arguments = { tags: "#1" };
	append(1, { same: true });
	append(2, { same: true });
	const originals = structuredClone(f.entries);
	const baseline = send(await wire());
	const mark = ordinal => f.rt.reduce([{ kind: "message", ordinal }], "model", f.host);
	assert.deepEqual(mark(2).argumentsRetained, ["#2"]);
	assert(f.rt.flush(f.host).ok);
	const retained = send(await wire());
	assert.deepEqual(retained.messages[1], baseline.messages[1]);
	assert.deepEqual(retained.messages[1].content.map(p => p.type), ["thinking", "text", "tool_use", "tool_use"]);
	assert.equal(mark(4).accepted.length, 1);
	assert(f.rt.flush(f.host).ok);
	f.reset();
	const partial = send(await wire());
	assert.deepEqual(partial.messages[1], baseline.messages[1]);
	assert.match(JSON.stringify(partial.messages[2]), /#4 omitted.*call #2\/1/);
	assert.match(JSON.stringify(partial.messages[2]), /EVIDENCE_0_1/);
	assert.equal(mark(3).accepted.length, 1);
	assert(f.rt.flush(f.host).ok);
	const folded = JSON.stringify(send(await wire()).messages);
	assert.match(folded, /completed tools #2/);
	assert.doesNotMatch(folded, /empty-but-signed|id_0_|step-0|EVIDENCE_0/);
	assert.deepEqual(f.entries, originals);
});

test("Anthropic Messages: identical empty Thinking with and without a signature take different Reduce paths", async t => {
	const { f, wire, send, append, config } = run(t, claude);
	config(10_000); // Fit both controls and the protected tail before any marks apply.
	for (let i = 0; i < 4; i++) append(i, { same: true });
	for (const i of [1, 4]) {
		const content = f.entries[i].message.content;
		content.unshift({ type: "thinking", thinking: "", thinkingSignature: i === 1 ? "opaque" : "" });
		content.splice(1, 1);
	}
	const before = send(await wire());
	assert.equal(f.rt.reduce([2, 5].map(ordinal => ({ kind: "message", ordinal })), "model", f.host).accepted.length, 2);
	assert(f.rt.flush(f.host).ok);
	const after = send(await wire());
	assert.deepEqual(after.messages[1], before.messages[1]);
	assert.deepEqual(after.messages[1].content.map(p => p.type), ["thinking", "tool_use", "tool_use"]);
	assert.deepEqual(after.messages[3].content.map(p => p.type), ["tool_use", "tool_use"]);
	assert.deepEqual(after.messages[3], before.messages[3]);
});

test("Anthropic Messages: a failed result keeps the original signed tool turn on its native route only", async t => {
	const { f, route, wire, send, append } = run(t, claude, "claude-sonnet-4-6");
	append(0, { same: true });
	const blocks = f.entries[1].message.content;
	blocks.unshift({ type: "thinking", thinking: "work", thinkingSignature: "private-sig" });
	blocks.splice(2, 0, { type: "thinking", thinking: "", redacted: true, thinkingSignature: "redacted-token" });
	f.entries[2].message.isError = true;
	append(1, { same: true });
	append(2, { same: true });
	const original = send(await wire()).messages[1];
	const marks = [2, 3, 4].map(ordinal => ({ kind: "message", ordinal }));
	assert.equal(f.rt.reduce(marks, "model", f.host).accepted.length, 3);
	assert(f.rt.flush(f.host).ok);
	assert.deepEqual(send(await wire()).messages[1], original);
	const provider = route.provider;
	route.provider = "other";
	const foreign = send(await wire()).messages[1];
	assert.deepEqual(foreign.content.map(p => p.type), ["tool_use", "tool_use"]);
	route.provider = provider;
	f.reset();
	assert.deepEqual(send(await wire()).messages[1], original);
});

test("custom Anthropic template retains partial signed calls only for the exact API", async t => {
	const { f, route, wire, send, append } = run(t, claude, "claude-sonnet-4-6", "opaque-custom");
	writeConfig(f.agentDir, {
		...f.cfg, protocolTemplates: { "opaque-custom": claude, "second-api": claude },
		tokenProfiles: [route.api, "second-api"].map(api => ({ ...route, api, encoding: "o200k_base" })),
	});
	for (let i = 0; i < 3; i++) append(i, { same: true });
	const turn = f.entries[1].message;
	turn.content.unshift({ type: "thinking", thinking: "", thinkingSignature: "attached" });
	turn.content[1].text = "keep ".repeat(300);
	const baseline = send(await wire()).messages[1];
	assert.equal(f.rt.reduce([{ kind: "message", ordinal: 2 }], "model", f.host).accepted.length, 1);
	assert.equal(f.rt.status(f.host).queue.tokens, 0);
	assert(f.rt.flush(f.host).ok);
	f.reset();
	assert.deepEqual(send(await wire()).messages[1], baseline);
	route.api = "second-api";
	assert.deepEqual(send(await wire()).messages[1].content.map(p => p.type), ["tool_use", "tool_use"]);
	assert.equal(turn.api, "opaque-custom");
});

test("Anthropic Messages: a pending signed step credits its text only when the entire group can fold", async t => {
	const { f, append } = run(t, claude, "custom-model");
	append(0, { same: true });
	const assistant = f.entries[1].message;
	assistant.content.unshift({ type: "thinking", thinking: "reason", thinkingSignature: "signed" });
	assistant.content[1].text = "note ".repeat(1300);
	append(1, { same: true });
	append(2, { same: true });
	const mark = ordinal => f.rt.reduce([{ kind: "message", ordinal }], "user", f.host);
	assert.equal(mark(2).accepted.length, 1);
	assert.equal(f.rt.status(f.host).queue.tokens, 0);
	assert(f.rt.flush(f.host).ok);
	for (const ordinal of [3, 4]) mark(ordinal);
	assert.ok(f.rt.status(f.host).queue.tokens > 2400, "result marks unlock the retained turn");
});

test("Anthropic Messages: signed and redacted prose keep their blocks and carry addresses on following user turns", async t => {
	const { f, route, send, wire, append } = run(t, claude, "claude-sonnet-4-6");
	const answer = (...content) => f.add("assistant", "", { ...route, usage: { output: 64 }, stopReason: "stop", content });
	answer({ type: "thinking", thinking: "check", thinkingSignature: "sig" }, text("first"), text("last\n\n[#3]"));
	f.add("user", "more");
	answer({ type: "thinking", thinking: "", redacted: true, thinkingSignature: "opaque" }, text("no tag"));
	f.add("user", "verify");
	const plain = send(await wire());
	assert.deepEqual(plain.messages[1].content, [
		{ type: "thinking", thinking: "check", signature: "sig" }, text("first"), text("last\n\n[#3]"),
	]);
	assert.match(JSON.stringify(plain.messages[2]), /\[#3\] \[prev assistant: #2; trailing #3 is stale\] more/);
	assert.deepEqual(plain.messages[3].content, [{ type: "redacted_thinking", data: "opaque" }, text("no tag")]);
	assert.match(JSON.stringify(plain.messages[4]), /\[#5\] \[prev assistant: #4\] verify/);
	f.reset();
	append(1, { same: true });
	const next = send(await wire());
	for (const i of [1, 3]) assert.deepEqual(next.messages[i], plain.messages[i]);
	for (const i of [2, 4]) assert.equal(next.messages[i].content[0].text, plain.messages[i].content[0].text);
	const receipt = next.messages.at(-1).content;
	assert.match(JSON.stringify(receipt[0]), /\[#7\] \[call #6\/2\] /);
	assert.doesNotMatch(JSON.stringify(receipt), /prev assistant:/);
});

test("AnyRouter Neon CC: cut strips only retired addresses on the very first shortened request", async t => {
	const { f, route, send, wire, append, config } = run(t, claude, "gemini-4-neon-cc-format");
	route.provider = "AnyRouter";
	config(4800);
	const answer = (value, key) => f.add("assistant", "", {
		...route, stopReason: "stop", usage: { output: 100 }, content: [
			{ type: "thinking", thinking: "opaque", thinkingSignature: key }, text(value),
		],
	});
	answer("OLD" + " old".repeat(6000) + "\n\n[#3]", "one");
	f.add("user", "second");
	answer("ACTIVE", "two");
	f.add("user", "use tools");
	append(1, { same: true, img: true, reverse: false });
	const duplicate = "[prev assistant: #2; trailing #3 is stale]";
	f.entries.at(-2).message.content[0].text += duplicate;
	f.rt.authorizeCut(f.host);
	const body = await wire();
	const original = structuredClone(body);
	assert.equal(JSON.stringify(body).split(duplicate).length - 1, 2);
	const cut = send(body);
	assert.deepEqual(body, original);
	const output = JSON.stringify(cut);
	assert(output.includes(MARKER));
	assert.doesNotMatch(output, /OLD/);
	assert.equal(output.split(duplicate).length - 1, 1); // Only the actual result body.
	assert.match(output, /\[#5\] \[prev assistant: #4\] use tools/);
	assert(output.includes(image.data));
	f.reset();
	assert.deepEqual(history(send(await wire())), history(cut));
});

test("for a small pressured rewrite GPT preserves recent work for three successful replies, then applies", async t => {
	const { f, append, route, wire } = run(t, responses, "gpt-6.3-astra");
	writeConfig(f.agentDir, { ...f.cfg, threshold: { mode: "tokens", tokens: 50000 } });
	const finish = async n => {
		const payload = await wire();
		const total = f.rt.status(f.host).occupancy.tokens;
		const sent = f.rt.admit(f.host, payload, route);
		append(n, { same: true });
		const m = f.entries.at(-3).message;
		m.content.unshift({ type: "thinking", thinking: "", thinkingSignature: JSON.stringify({
			type: "reasoning", id: "rs_" + n, encrypted_content: "x".repeat(14000), summary: [],
		}) });
		m.usage = { input: total, output: 3045, cacheRead: 0, cacheWrite: 0, reasoning: 3000 };
		const receipt = f.rt.requestFinished(true, total, undefined, m);
		return { sent, receipt };
	};
	for (let n = 0; n < 3; n++) await finish(n);
	writeConfig(f.agentDir, { ...f.cfg, threshold: { mode: "tokens", tokens: 5000 } });
	assert.equal(f.rt.reduce(parseTags("#3").targets, "user", f.host).accepted.length, 1);
	for (let n = 3; n <= 6; n++) {
		const preview = f.rt.status(f.host);
		assert.equal(preview.changes.hold, n < 6, "projected hold " + n);
		assert(preview.changes.exposed > 0);
		for (let visit = 0; visit < 4; visit++) assert.deepEqual(f.rt.status(f.host), preview);
		if (n > 3) {
			const detached = f.rt.status(f.host);
			assert(detached.meter.lastReview);
			detached.meter.lastReview.waits = 999;
			assert.deepEqual(f.rt.status(f.host), preview, "a view cannot change the live prefix review");
		}
		const { sent, receipt } = await finish(n);
		assert.equal(receipt.meter.prefixReview?.held, n < 6, "review " + n);
		// The fixture returns the parallel results in reverse order.
		assert.equal(JSON.stringify(sent.input).includes("EVIDENCE_0_1"), n < 6, "wire " + n);
		assert(JSON.stringify(sent.input).includes("EVIDENCE_0_0"));
	}
});

const dummy = "skip_thought_signature_validator";
function signedStep(t, id = "gemini-4-neon") {
	const env = run(t, google, id);
	const { f, append } = env;
	append(0, { same: true });
	const m = f.entries[1].message;
	m.usage = { output: 1350, reasoning: 1250 };
	m.content[1].thoughtSignature = "QUJD";
	m.content[1].arguments.thoughtSignature = "argument-data";
	m.content.unshift({ type: "thinking", thinking: "recap ".repeat(120) });
	return { ...env, m };
}

test("Reasoning:N queues only the signed Gemini step, keeps parallel calls and commentary, survives reopen", async t => {
	const { f, wire, send, m } = signedStep(t);
	const reduce = async tags => (await createReduceTool({ runtime: f.rt, view: () => f.host })
		.execute("task", { tags })).content[0].text;
	const copy = structuredClone(m);
	assert.match(await reduce("Reasoning:2"), /protected, waiting: Reasoning:2/);
	assert.equal(f.rt.flush(f.host).ok, false);
	assert.deepEqual(f.project()[1], copy);
	f.add("user", "more");
	f.add("assistant", "ok");
	f.reset();
	assert.match(await reduce("reasoning:2"), /already queued: Reasoning:2/);
	const before = send(await wire());
	const admission = f.rt.lastEstimate;
	const { queue, occupancy } = f.rt.status(f.host);
	assert(queue.tokens > 100 && queue.tokens < 200);
	assert(f.rt.flush(f.host).ok);
	assert.equal(occupancy.tokens - f.rt.status(f.host).occupancy.tokens, queue.tokens);
	const sent = send(await wire());
	assert(admission - f.rt.lastEstimate > 1250);
	const expected = structuredClone(before.contents);
	const model = expected.find(row => row.role === "model");
	model.parts = model.parts.filter(p => !p.thought);
	model.parts.find(p => p.functionCall).thoughtSignature = dummy;
	assert.deepEqual(sent.contents, expected);
	assert.deepEqual(m, copy);
	f.reset();
	assert.deepEqual(send(await wire()).contents, expected);
	assert.match(await reduce("Reasoning:2"), /already applied/);
	assert.match(await reduce("#2"), /queued 1/);
	assert(f.rt.flush(f.host).ok);
	const full = send(await wire()).contents.find(row => row.role === "model");
	assert.deepEqual(full.parts, model.parts.filter(p => p.functionCall));
});

test("whole Gemini reduction uses the first call only; admission binds the dummy to the exact projected call", async t => {
	const { f, wire, send, m } = signedStep(t, "gemini-3-pro");
	m.content[1].textSignature = "QUJD";
	m.content.at(-1).thoughtSignature = "REVG";
	f.add("user", "more");
	f.add("assistant", "ok");
	const queue = tags => f.rt.reduce(parseTags(tags).targets, "user", f.host);
	assert.equal(queue("Reasoning:2").accepted.length, 1);
	assert.equal(queue("#2").accepted.length, 1);
	assert.equal(f.rt.status(f.host).queue.count, 1);
	assert(f.rt.flush(f.host).ok);
	const parts = send(await wire()).contents.find(x => x.role === "model").parts;
	assert.deepEqual(parts.map(p => p.thoughtSignature), [dummy, undefined]);
	for (const tamper of [
		p => { p[1].thoughtSignature = dummy; },
		p => { delete p[0].thoughtSignature; },
		p => { p[0].functionCall.args.path = "new"; },
		p => { p[0].thoughtSignature = "REVG"; },
	]) {
		// Pi shares argument objects with the Session. Change the wire copy only.
		const body = await wire();
		body.contents = structuredClone(body.contents);
		tamper(body.contents.find(x => x.role === "model").parts);
		assert.throws(() => send(body), e => e.code === "REASONING");
	}
});

test("Google fills a missing first signature on current foreign steps and restores native evidence on return", async t => {
	const { f, append, send, route, wire, m, config } = signedStep(t);
	config(29000);
	append(1, { same: true });
	f.entries.at(-3).message.content[1].thoughtSignature = "REVG";
	const original = structuredClone(m);
	const source = send(await wire());
	const other = model(google, "gemini-4-carbon");
	const change = async () => {
		f.host.feedbackModel = other;
		return build(other, f.project());
	};
	const bare = await change();
	const calls = p => p.contents.flatMap(row => row.parts.filter(p => p.functionCall));
	assert(calls(bare).every(c => c.thoughtSignature === undefined));
	const switched = f.rt.admit(f.host, bare, other);
	assert.deepEqual(calls(switched).map(c => c.thoughtSignature), [dummy, undefined, dummy, undefined]);
	assert(!JSON.stringify(switched).includes("QUJD"));
	assert(calls(bare).every(c => c.thoughtSignature === undefined));
	assert.deepEqual(m, original);
	f.rt.requestFinished(true);
	f.host.feedbackModel = route;
	assert.deepEqual(send(await wire()).contents, source.contents);
	const edited = await change();
	const second = calls(edited)[1].functionCall;
	second.args = { ...second.args, path: "different" };
	assert.throws(() => f.rt.admit(f.host, edited, other), /mapping|argument|call/i);
});

test("Google binds migrated parallel calls by the normalized IDs produced by Pi", async t => {
	const { append, wire, send } = run(t, google, "gemini-4-carbon");
	append(0);
	const p = send(await wire());
	const calls = p.contents.flatMap(row => row.parts.filter(p => p.functionCall));
	assert.deepEqual(calls.map(c => c.thoughtSignature), [dummy, undefined]);
	assert(!JSON.stringify(p).includes("PRIVATE_FOREIGN"));
});

test("Google binds the first surviving dummy after a History Cut and strips it on a foreign route", async t => {
	const { f, append, wire, send, config, route } = signedStep(t);
	f.entries.unshift({ type: "message", id: "failed", parentId: null,
		message: { ...structuredClone(f.entries[1].message), stopReason: "aborted" } });
	f.entries[1].parentId = "failed";
	append(1, { same: true });
	f.entries.at(-3).message.content[1].thoughtSignature = "REVG";
	f.add("user", "more");
	f.add("assistant", "ok");
	assert.equal(f.rt.reduce(parseTags("Reasoning:3,Reasoning:6").targets, "user", f.host).accepted.length, 2);
	assert(f.rt.flush(f.host).ok);
	const before = send(await wire());
	assert.equal(JSON.stringify(before.contents).split(dummy).length, 3);
	config(2100, 29000);
	f.rt.authorizeCut(f.host);
	const cut = send(await wire());
	assert(JSON.stringify(cut.contents).includes(MARKER));
	assert.equal(JSON.stringify(cut.contents).split(dummy).length, 2);
	f.reset();
	assert.deepEqual(send(await wire()).contents, cut.contents);
	const other = model(google, "gemini-4-carbon");
	f.host.feedbackModel = other;
	const foreign = f.rt.admit(f.host, await build(other, f.project()), other);
	assert(!JSON.stringify(foreign.contents).includes(dummy));
	f.rt.requestFinished(true);
	f.host.feedbackModel = route;
	assert.deepEqual(send(await wire()).contents, cut.contents);
});

test("identical call IDs reused on separate steps bind independently, including with signed output paused", async t => {
	const { f, wire, send, route, append } = signedStep(t);
	append(0, { same: true });
	const second = f.entries[4].message;
	second.content[1].thoughtSignature = "REVG";
	second.content[1].arguments.thoughtSignature = "argument-data";
	f.add("user", "more");
	f.add("assistant", "ok");
	writeConfig(f.agentDir, { ...f.cfg, tokenProfiles: [{ ...route, trustReasoningOutput: false }] });
	const mark = ordinal => f.rt.reduce([{ kind: "reasoning", ordinal }], "model", f.host);
	assert.equal(mark(2).accepted.length, 1);
	assert(f.rt.flush(f.host).ok);
	const moved = await wire();
	const [firstCall, otherCall] = moved.contents.flatMap(row => row.parts.filter(p => p.thoughtSignature));
	delete firstCall.thoughtSignature;
	otherCall.thoughtSignature = dummy;
	assert.throws(() => send(moved), e => e.code === "REASONING");
	assert.equal(mark(5).accepted.length, 1);
	assert(f.rt.flush(f.host).ok);
	const saved = send(await wire());
	assert.deepEqual(saved.contents.flatMap(row => row.parts.flatMap(p => p.thoughtSignature ?? [])), [dummy, dummy]);
});

test("a small step stays reviewable after a switch or reasoning removal; approval stays bound to current evidence", async t => {
	const { f, m, wire, send } = signedStep(t);
	Object.assign(m.usage, { input: 2000, cacheRead: 0, cacheWrite: 0 });
	m.content[2].thoughtSignature = "QUJD".repeat(1250);
	f.add("user", "next");
	f.add("assistant", "done");
	send(await wire());
	const item = f.rt.status(f.host).materials.find(x => x.tag === 2);
	assert(item.selective);
	const switched = { ...f.host, feedbackModel: { ...f.host.feedbackModel, model: "gemini-4-carbon" } };
	const foreign = f.rt.status(switched).materials.find(x => x.tag === 2);
	assert.equal(foreign.reasoning, 0);
	assert.equal(foreign.selective, false);
	assert.throws(() => f.rt.queueMaterial(switched, item.key, "group"), /changed/);
	const q = f.rt.queueMaterial(f.host, item.key, "reasoning");
	assert.deepEqual(q.accepted.map(i => i.label), ["Reasoning:2"]);
	assert.deepEqual(f.rt.status(f.host).materials, []);
	assert(f.rt.flush(f.host).ok);
	const spent = f.rt.status(f.host).materials.find(x => x.tag === 2);
	assert.equal(spent.reasoning, 0);
	assert.notEqual(spent.key, item.key);
	const sent = JSON.stringify(send(await wire()).contents);
	assert.match(sent, /functionCall/);
	assert.match(sent, /skip_thought_signature_validator/);
});

test("an attested small signed step can be selected and folded after its results", async t => {
	const { f, wire, send, m } = signedStep(t);
	Object.assign(m.usage, { input: 2000, cacheRead: 0, cacheWrite: 0 });
	m.content[2].thoughtSignature = "QUJD".repeat(1250);
	f.add("user", "next");
	f.add("assistant", "done");
	send(await wire());
	assert.equal(f.rt.reduce([3, 4].map(ordinal => ({ kind: "message", ordinal })), "model", f.host).accepted.length, 2);
	assert(f.rt.flush(f.host).ok);
	const item = f.rt.status(f.host).materials.find(x => x.tag === 2);
	assert(item.reasoning > 0);
	assert(item.selective);
	assert.equal(f.rt.queueMaterial(f.host, item.key, "group").accepted.length, 1);
	assert(f.rt.flush(f.host).ok);
	const raw = JSON.stringify(send(await wire()).contents);
	assert.match(raw, /completed tools #2/);
	assert.doesNotMatch(raw, /functionCall|functionResponse/);
});

test("reasoning alone survives a rejected pressure batch, then permits a later pair replacement", async t => {
	const { f, m, send, wire, config } = signedStep(t);
	m.content[2].arguments.body = "data ".repeat(500);
	f.add("user", "more");
	f.add("assistant", "ok");
	send(await wire());
	const mark = f.rt.reduce([{ kind: "reasoning", ordinal: 2 }], "model", f.host);
	assert.equal(mark.accepted.length, 1);
	const pair = id => f.rt.pairChange({ id, edits: [{ resultTag: 4, mode: "replace",
		changes: [{ key: "/result", keep: true }] }] }, f.host).edits[0].state;
	assert.equal(pair("early"), "rejected");
	config(500, 29000);
	const blocked = await wire();
	assert(JSON.stringify(blocked.contents).includes(dummy));
	delete blocked.contents.find(row => row.role === "model").parts.find(p => p.functionCall).thoughtSignature;
	assert.throws(() => send(blocked), e => e.code === "REASONING");
	assert.equal(f.rt.status(f.host).queue.count, 1);
	f.reset();
	assert(JSON.stringify(send(await wire()).contents).includes(dummy));
	assert.equal(f.rt.status(f.host).queue.count, 0);
	assert.equal(pair("after"), "queued");
	const preview = f.rt.status(f.host);
	assert.equal(preview.changes.pairs, 1);
	assert.equal(preview.queue.count, 0);
	assert(preview.changes.preview < preview.occupancy.tokens);
	assert(f.rt.flush(f.host, preview.changes.key).ok);
	assert.equal(f.rt.status(f.host).occupancy.tokens, preview.changes.preview);
	const result = JSON.stringify(send(await wire()).contents);
	assert(result.includes("<dynamite-holder>"));
	assert(result.includes("EVIDENCE_0_0"));
	assert(!result.includes("recap ") && !result.includes(dummy));
});

test("reasoning marks cannot erase results, unsigned or non-native replies or become summary ranges", t => {
	const { f, m } = signedStep(t);
	const reduce = tags => f.rt.reduce(parseTags(tags).targets, "model", f.host);
	assert.equal(reduce("Reasoning:1,Reasoning:3").rejected.length, 2);
	assert.throws(() => f.rt.compression({ id: "r", tags: "Reasoning:2", replacementText: "gone" }, f.host));
	const original = structuredClone(m);
	for (const change of [{ api: claude }, { model: "gemini-2.5-pro" }, { provider: "other" },
		{ content: [text("answer")] }, { content: original.content.slice(-1) },
		{ content: [{ ...original.content[2], thoughtSignature: "not-valid!" }] },
		{ content: [{ ...original.content[2], thoughtSignature: dummy }] }]) {
		Object.assign(m, original, change);
		assert.equal(reduce("Reasoning:2").rejected.length, 1);
	}
	assert.equal(f.rt.status(f.host).queue.count, 0);
	Object.assign(m, original);
	const both = reduce("Reasoning:2,#2");
	assert.deepEqual(both.accepted.map(x => x.label), ["#2"]);
});

for (const api of apis) {
	for (const carrier of ["user", "receipt"]) test(api + ": cut retires only the generated prose link on a retained " + carrier, async t => {
		const { f, route, send, wire, append, config } = run(t, api);
		config(4800);
		const old = text("OLD" + " old".repeat(6000));
		if (api.endsWith("responses")) old.textSignature = JSON.stringify({v:1,id:"msg_old",phase:"final_answer"});
		f.add("assistant", "", { ...route, usage: { output: 6000 }, stopReason: "stop", content: [old] });
		const duplicate = "[prev assistant: #2]";
		if (carrier === "user") f.add("user", "retain " + duplicate, {content:[text("retain " + duplicate), image]});
		append(1, { same: true, reverse: false, img: true });
		if (carrier === "receipt") {
			f.entries.at(-2).message.content[0].text += duplicate;
			f.entries.at(-2).message.isError = true;
			append(2, { same: true }); // age the source past the two-step floor
		}
		f.rt.authorizeCut(f.host);
		const body = await wire();
		const original = structuredClone(body);
		assert.equal(JSON.stringify(body).split(duplicate).length, 3);
		const cut = send(body);
		assert.deepEqual(body, original);
		const output = JSON.stringify(cut);
		assert(output.includes(MARKER));
		assert.doesNotMatch(output, /OLD/);
		assert(output.includes("EVIDENCE_1_1"));
		assert(output.includes(image.data));
		assert.equal(output.split(duplicate).length, 2);
		f.reset();
		assert.deepEqual(history(send(await wire())), history(cut));
	});

	test(api + ": reduced parallel calls reach the SDK without invented assistant prose", async (t) => {
		const { f, append, wire, send } = run(t, api);
		append(0, { same: true });
		append(1, { same: true });
		f.add("user", "more");
		f.add("assistant", "done");
		const before = structuredClone(f.entries);
		f.rt.reduce([2, 3].map(ordinal => ({ kind: "message", ordinal })), "model", f.host);
		assert(f.rt.flush(f.host).ok);
		const sent = history(send(await wire()));
		const s = JSON.stringify(sent);
		assert(!s.includes("[#2 omitted]") && !s.includes("step-0"));
		assert(s.includes("[#3 omitted] [call #2/2]") && s.includes("[#4] [call #2/1]"));
		assert(s.includes("path0-0") && s.includes("path0-1") && s.includes("step-1"));
		assert(!s.includes("EVIDENCE_0_1") && s.includes("EVIDENCE_0_0"));
		assert.deepEqual(f.entries, before);
		f.reset();
		assert.deepEqual(history(send(await wire())), sent);
		assert.match(f.rt.reader(f.host).expand({ tag: 2, tokenLimit: 512 }).text, /step-0/);
	});

	test(api + ": result addresses survive SDK conversion without an assistant marker", async (t) => {
		const { f, route, append, wire, send } = run(t, api);
		append(0, { same: true });
		const source = f.entries[1].message;
		source.content = source.content.filter((part) => part.type === "toolCall");
		const sig = (phase) => JSON.stringify({ v: 1, id: "msg_" + phase, phase });
		const final = { ...text("Finished\n\n[#99]"), textSignature: sig("final_answer") };
		const progress = { ...text("Progress"), textSignature: sig("commentary") };
		f.add("assistant", "", { ...route, stopReason: "stop", content: [progress, final] });
		f.add("user", "continue");
		const before = structuredClone(f.entries);
		const body = await wire();
		const output = JSON.stringify(history(send(body)));
		assert(output.includes("[#3] [call #2/2]"));
		assert(output.includes("[#4] [call #2/1]"));
		assert(!output.includes("[#2] "));
		assert(output.includes("Progress") && output.includes("Finished") && output.includes("[#6] [prev assistant: #5; trailing #99 is stale] continue"));
		if (api === responses || api === codex) {
			const items = body.input.filter((x) => x.role === "assistant");
			assert.deepEqual(
				items.map((x) => [x.phase, x.content[0].text]),
				[["commentary", "Progress"], ["final_answer", "Finished\n\n[#99]"]],
			);
		}
		assert.deepEqual(f.entries, before);
		f.reset();
		assert.deepEqual(history(await wire()), history(body));
	});
}
for (const api of apis) {
	test(api + ": a custom API uses its global template for actual SDK parallel calls, cut and reopen", async t => {
		const alias = api === responses ? "oai-responses-ws" : "opaque-custom";
		const { f, wire, send, route, append } = run(t, api, undefined, alias);
		writeConfig(f.agentDir, {
			...f.cfg,
			threshold: { mode:"tokens", tokens:5400 },
			tokenProfiles: [{ ...route, encoding:"o200k_base" }],
			...(api === responses ? {} : { protocolTemplates: { [alias]:api } }),
		});
		for (let n = 0; n < 8; n++) append(n, { same:true });
		f.rt.authorizeCut(f.host);
		const cut = send(await wire());
		assert.match(JSON.stringify(cut), /EVIDENCE_7_0/);
		assert.doesNotMatch(JSON.stringify(cut), /EVIDENCE_0_0/);
		assert(JSON.stringify(cut).includes(MARKER));
		assert.equal(f.entries[1].message.api, alias);
		f.reset();
		assert.deepEqual(history(send(await wire())), history(cut));
	});
}

for (const api of [...apis, "gemini-2.5-flash"]) {
	test(
		api + ": foreign parallel calls, media, skipped attempts and native re-conversion after cut",
		async (t) => {
			const noId = api === "gemini-2.5-flash";
			const { f, wire, append, send } = run(t, noId ? google : api, noId ? api : undefined);
			for (let n = 0; n < 8; n++) {
				if (n === 3) f.add("bashExecution", "", { excludeFromContext: true, command: "EXCLUDED" });
				if (n === 4) f.add("assistant", "ABORTED", { stopReason: "aborted" });
				append(n, { img: n === 1 || n === 7, reverse: !noId, orphan: n === 2 });
			}
			f.add("custom", "KEEP_HOST", { customType: "host" });
			const before = structuredClone(f.entries);
			const body = await wire();
			assert(!JSON.stringify(body).includes("PRIVATE_FOREIGN"));
			assert.throws(() => send(body), /ctx-takeover/);
			f.rt.authorizeCut(f.host);
			const cut = send(await wire()),
				s = JSON.stringify(cut);
			assert(
				s.includes(MARKER) &&
					s.includes("TASK_572") &&
					s.includes("KEEP_HOST") &&
					s.includes("EVIDENCE_7_0") &&
					!s.includes("EVIDENCE_0_0"),
			);
			assert.equal(s.split(image.data).length, 2);
			assert(f.rt.lastEstimate <= 5400);
			assert.deepEqual(f.entries, before);
			f.reset();
			assert.deepEqual(history(send(await wire())), history(cut));
			assert(f.rt.reader(f.host).expand({ tag: 3, tokenLimit: 512 }).text.includes("EVIDENCE_0_"));
		},
	);
}
for (const api of apis) {
	test(api + ": do not cut a mismatched result or rewrite a changed call", async (t) => {
		const { f, wire, append, send } = run(t, api);
		for (let i = 0; i < 7; i++) append(i);
		const payload = await wire(),
			rows = history(payload);
		const replace = (x) => (x === "path0-0" ? "wrong-path" : x);
		const altered = {
			...payload,
			[payload.messages ? "messages" : payload.input ? "input" : "contents"]: JSON.parse(
				JSON.stringify(rows),
				(_, x) => (typeof x === "string" ? replace(x).replace("path0-0", "wrong-path") : x),
			),
		};
		f.rt.authorizeCut(f.host);
		assert.throws(() => send(altered), /mapping|call|argument/i);
		const bad = JSON.parse(JSON.stringify(payload).replace("EVIDENCE_0_1", "EVIDENCE_0_0"));
		f.rt.authorizeCut(f.host);
		assert.throws(() => send(bad), /mapping|result|receipt/i);
		assert.equal(f.rt.lastEstimate, undefined);
	});
}
for (const api of [claude, google, responses, codex]) {
	test(api + ": stop colliding normalized IDs even below target", async (t) => {
		const { append, send, wire } = run(t, api);
		append(0, { collision: true });
		const awaited = await wire();
		assert.throws(() => send(awaited), /call|ambiguous/i);
	});
}
test("Gemini without IDs rejects ambiguous same-name reversed receipts", async (t) => {
	const { append, send, wire } = run(t, google, "gemini-2.5-flash");
	append(0);
	const b = await wire();
	assert.throws(() => send(b), /order|ambiguous/i);
});
for (const api of [codex, responses]) {
	test(
		api + ": native reasoning or text after the call belongs to the same reply; a user interruption does not",
		async (t) => {
			const { f, append, send, wire } = run(t, api);
			for (let n = 0; n < 6; n++) {
				append(n, { same: true });
				f.entries
					.at(-3)
					.message.content.push(
						{
							type: "thinking",
							thinking: "",
							thinkingSignature: JSON.stringify({
								type: "reasoning",
								id: "rs_" + n,
								summary: [],
								encrypted_content: "native_" + n,
							}),
						},
						text("trailer"),
					);
			}
			const b = await wire();
			const changed = structuredClone(b);
			changed.input.splice(changed.input.findIndex((m) => m.type === "function_call") + 1, 0, {
				role: "user",
				content: "INTRUDER",
			});
			f.rt.authorizeCut(f.host);
			assert.throws(() => send(changed), /Interrupted|mapping/i);
			f.rt.authorizeCut(f.host);
			const result = send(b);
			f.reset();
			assert.deepEqual(history(send(await wire())), history(result));
		},
	);
}
for (const api of [claude, google]) {
	test(
		api + ": opaque allowances are bound to the issuing block, per assistant, and cannot justify automatic cuts",
		async (t) => {
			const { f, append, wire, send, config } = run(t, api);
			append(1, { same: true });
			const msg = f.entries.at(-3).message;
			const sig = "QUJD".repeat(5000);
			if (api === google) msg.content.at(-1).thoughtSignature = sig;
			else msg.content.unshift({ type: "thinking", thinking: "", redacted: true, thinkingSignature: sig });
			const b = await wire();
			send(b);
			const size = f.rt.lastEstimate;
			assert(size < 2600);
			config(1400, size - 1);
			const limited = await wire();
			assert.throws(
				() => send(limited),
				(e) => e.code === "CAPACITY",
			);
			config();
			const changed = JSON.parse(JSON.stringify(await wire()).replace(sig, "RkFLRQ=="));
			assert.throws(
				() => send(changed),
				(e) => e.code === "REASONING",
			);
			if (api === google) {
				const swapped = await wire();
				const parts = swapped.contents.find((m) => m.role === "model").parts;
				const from = parts.find((p) => p.thoughtSignature),
					target = parts.find((p) => p.functionCall && !p.thoughtSignature);
				target.thoughtSignature = from.thoughtSignature;
				delete from.thoughtSignature;
				assert.throws(
					() => send(swapped),
					(e) => e.code === "REASONING",
				);
			}
		},
	);
}
for (const [label, part] of [
	[
		"visible summary with an empty encrypted field",
		{ encrypted_content: "", summary: [{ type: "summary_text", text: "visible ".repeat(300) }] },
	],
	["reasoning_text", { summary: [], content: [{ type: "reasoning_text", text: "visible ".repeat(300) }] }],
]) {
	test("Responses counts " + label + " as text without a trusted output allowance", async (t) => {
		const { f, route, send, append, wire } = run(t, responses);
		writeConfig(f.agentDir, {
			...f.cfg,
			tokenProfiles: [{ ...route, encoding: "o200k_base", trustReasoningOutput: false }],
		});
		append(1, { same: true });
		f.entries
			.at(-3)
			.message.content.unshift({
				type: "thinking",
				thinking: "",
				thinkingSignature: JSON.stringify({ type: "reasoning", id: "rs_specimen", ...part }),
			});
		const b = await wire();
		send(b);
		const full = f.rt.lastEstimate;
		const reduced = JSON.parse(JSON.stringify(await wire()).replace("visible ".repeat(300), "visible"));
		send(reduced);
		assert(full - f.rt.lastEstimate >= 290);
		const changed = await wire();
		changed.input.find((m) => m.type === "reasoning").encrypted_content = "different";
		assert.throws(
			() => send(changed),
			(e) => e.code === "REASONING",
		);
	});
}
for (const api of [responses, codex]) {
	for (const additional of [true, false]) {
		test(api + ": custom template keeps " + (additional ? "additional_tools" : "client tool search") +
			" and effort controls through a cut and reopen", async t => {
			const alias = api === responses ? "oai-responses-ws" : "opaque-codex";
			const { f, route, append, send } = run(t, api, undefined, alias);
			if (api === codex) writeConfig(f.agentDir, {
				...f.cfg, threshold:{mode:"tokens",tokens:5400}, tokenProfiles:[{...route,encoding:"o200k_base"}],
				protocolTemplates:{[alias]:api},
			});
			for (let i = 0; i < 9; i++) {
				append(i, { same:true });
				f.entries.at(-3).message.providerThinkingLevel = i < 4 ? "low" : i % 2 ? "high" : "medium";
			}
			const compat = {supportsMidConvoSystemMessages:true, supportsAdditionalTools:additional,
				supportsToolSearch:true, supportsMidConvoEffort:true};
			const delta = { role:"system", content:"new tools", timestamp:1, toolsAdded:[
				{ name:"read", description:"read a file", parameters:{type:"object",properties:{}} },
			] };
			const make = () => build(route, [delta, ...f.project()], compat, api);
			const before = await make();
			const controls = body => body.input.filter(item => item.type === "additional_tools" || item.type?.startsWith("tool_search_"));
			assert.deepEqual(controls(before).map(item => item.type), additional ?
				["additional_tools"] : ["tool_search_call","tool_search_output"]);
			assert(before.input.some(item => item.type === "configuration_update"));
			f.rt.authorizeCut(f.host);
			const cut = send(before);
			assert(JSON.stringify(cut).includes(MARKER));
			assert.deepEqual(controls(cut), controls(before));
			f.reset();
			const next = send(await make());
			assert.deepEqual(cut.input, next.input);
			assert.equal(cut.reasoning?.effort, next.reasoning?.effort);
		});
	}
}
for (const api of [claude, responses, codex]) {
	test(api + ": changing historical effort and a cut cannot leave stale overrides", async (t) => {
		const { f, append, wire, send } = run(t, api);
		for (let i = 0; i < 9; i++) {
			append(i, { same: true });
			f.entries.at(-3).message.providerThinkingLevel = i < 4 ? "low" : i % 2 ? "high" : "medium";
		}
		const make = () => wire({ supportsMidConvoEffort: true });
		const before = await make();
		assert(JSON.stringify(before).includes('"effort":"low"'));
		f.rt.authorizeCut(f.host);
		const cut = send(before);
		f.reset();
		const next = send(await make());
		assert.equal(cut.reasoning?.effort, next.reasoning?.effort);
		assert.deepEqual(history(cut), history(next));
	});
}
test("one signed Anthropic reply with many blocks is reserved once", async (t) => {
	const { f, append, wire, send } = run(t, claude);
	append(1, { same: true });
	const msg = f.entries.at(-3).message;
	const sig = (i) => ({ type: "thinking", thinking: "", redacted: true, thinkingSignature: "opaque-" + i });
	msg.usage.output = 220;
	msg.content.unshift(sig(1));
	send(await wire());
	const size = f.rt.lastEstimate;
	msg.content.unshift(sig(2));
	send(await wire());
	assert.equal(f.rt.lastEstimate, size);
});
test("an unidentified tool and a user task mixed into a tool carrier refuse the cut", async (t) => {
	for (const api of [chat, claude, google]) {
		const { f, append, wire, send } = run(t, api);
		for (let i = 0; i < 7; i++) append(i);
		const payload = await wire(),
			rows = history(payload);
		if (api === chat) delete rows.find((m) => m.tool_calls)?.tool_calls[0].function;
		else if (api === claude)
			rows.find((m) => m.content?.[0]?.type === "tool_result").content.push(text("new work"));
		else rows.find((m) => m.parts[0].functionResponse).parts.push({ text: "new work" });
		f.rt.authorizeCut(f.host);
		assert.throws(
			() => send(payload),
			(e) => e.code === "MAPPING",
		);
	}
});
test("signed empty Gemini text and Anthropic error images keep their original turn", async (t) => {
	for (const api of [google, claude]) {
		const { f, route, append, send, wire } = run(t, api);
		for (let i = 0; i < 7; i++) {
			if (api === google)
				f.add("assistant", "", {
					...route,
					usage: { output: 18 },
					content: [{ type: "text", text: "", textSignature: "QUJD" }],
				});
			append(i, { same: true, img: true });
			f.entries.at(-1).message.isError = true;
		}
		f.rt.authorizeCut(f.host);
		const outgoing = send(await wire());
		f.reset();
		assert.deepEqual(history(send(await wire())), history(outgoing));
	}
});
test("media cannot hide an appended instruction in a result being removed", async (t) => {
	for (const api of apis) {
		const { f, append, send, wire } = run(t, api);
		for (let n = 0; n < 7; n++) append(n, { img: true });
		const payload = JSON.parse(JSON.stringify(await wire()), (_, x) =>
			typeof x === "string" && x.includes("EVIDENCE_0_0") ? "new task " + x : x,
		);
		f.rt.authorizeCut(f.host);
		assert.throws(
			() => send(payload),
			(e) => e.code === "MAPPING",
			api,
		);
	}
});
test("replacing old user text at the wire boundary prevents a cut", async (t) => {
	const { f, append, send, wire } = run(t, google);
	for (let i = 0; i < 6; i++) append(i);
	f.add("user", "CURRENT TASK");
	const payload = await wire();
	payload.contents[0].parts = [{ text: "NEW TASK" }];
	f.rt.authorizeCut(f.host);
	assert.throws(
		() => send(payload),
		(e) => e.code === "MAPPING",
	);
});
test("supported APIs reserve locally on both native and custom endpoints independently of calibration", () => {
	for (const [api, baseUrl] of [
		[claude, "https://api.anthropic.com"],
		[codex, "https://chatgpt.com/backend-api"],
		[google, "https://generativelanguage.googleapis.com/v1beta"],
	]) {
		const r = { ...model(api), baseUrl };
		for (const route of [r, { ...r, baseUrl: baseUrl + ".invalid" }, { ...r, provider: "relay" }]) {
			const p = routePolicy({}, route);
			assert.equal(p.images, 8192);
			assert.equal(p.output, true);
			assert.ok(!("billing" in p));
		}
	}
});
test("new APIs include system and nested tool definitions, output cap, no remote references", async (t) => {
	for (const api of [google, claude, codex]) {
		const { f, wire, send, config } = run(t, api);
		config(5000, 8000);
		const b = await wire();
		const key = api === google ? "config" : api === claude ? "system" : "instructions";
		const extra = " huge".repeat(10000);
		assert.throws(
			() => send({ ...b, [key]: api === google ? { ...b.config, systemInstruction: extra } : extra }),
			/mandatory|capacity|tail/i,
		);
		assert.throws(
			() =>
				send({
					...b,
					...(api === google
						? { config: { ...b.config, cachedContent: "remote" } }
						: api === claude
							? { thread: { id: "remote" } }
							: { previous_response_id: "remote" }),
				}),
			(e) => e.code === "HISTORY",
		);
		if (api === google) {
			const full = { ...b, config: { ...b.config, maxOutputTokens: 32768 } };
			assert.deepEqual(send(full), full);
		}
	}
});
