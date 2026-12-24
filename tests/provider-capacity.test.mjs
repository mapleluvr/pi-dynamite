import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture-session.mjs";
import { writeConfig } from "../src/config.ts";
import { measure } from "../src/admission.ts";
import { attemptFor, confirmedRefusal } from "../src/provider-capacity.ts";
import { feedbackFor } from "../src/feedback.ts";

const route = { provider: "proxy", model: "gpt-6.3-astra", api: "openai-responses", contextWindow: 272000, maxTokens: 128000 };

function setup(t, active = route) {
	const f = fixture();
	t.after(() => f.rt.shutdown());
	f.host.feedbackModel = active;
	writeConfig(f.agentDir, {
		...f.cfg,
		threshold: { mode: "percentage", percentage: 75 },
		tokenProfiles: [{ ...active, trustReasoningOutput: true, imageReserveTokens: 4096 }],
	});
	f.add("user", "Task");
	const send = (input, extras = {}) => {
		f.project();
		const body = { model: active.model, input, ...extras };
		const sent = f.rt.admit(f.host, body, active);
		f.rt.requestFinished(true);
		assert.deepEqual(sent, body);
		return f.rt.lastEstimate;
	};
	return { f, send };
}

test("the catalog, a large tool schema and the output field do not set a local input ceiling", t => {
	const { send } = setup(t);
	const input = [{ role: "user", content: " keep".repeat(105000) }];
	const tools = [{ name: "schema", description: " schema".repeat(40400) }];
	const n = send(input, { tools, max_output_tokens: 128000 });
	assert(n > 145400 && n < 145500, n);
	assert.equal(send(input, { tools }), n);
	assert.equal(send(input, { tools, max_output_tokens: 512 }), n);
	assert(send(input, { tools: [{ description: " schema".repeat(180000) }] }) > route.contextWindow);
});

const item = i => ({ type: "reasoning", id: "rs_" + i, encrypted_content: "opaque-" + i, summary: [] });
function addSigned(f, items, usage, text) {
	f.add("assistant", "", {
		...route, stopReason: "stop", usage,
		content: [
			...items.map(x => ({ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(x) })),
			...(text ? [{ type: "text", text }] : []),
		],
	});
}

test("seven items cost one reported reasoning component; equal usage on a second reply counts separately", t => {
	const { f, send } = setup(t);
	send([]);
	const first = Array.from({ length: 7 }, (_, i) => item(i));
	const usage = { output: 14045, reasoning: 3008 };
	addSigned(f, first, usage);
	addSigned(f, [item(7)], usage);
	assert.equal(send(first), 3008);
	assert.equal(send([...first, item(7)]), 6016);
	assert.throws(() => send([...first, { ...item(7), encrypted_content: "tampered" }]), /signature/);
	assert.throws(() => send([...first, first[1]]), /signature/);
});

test("when Pi normalizes absent reasoning to zero, reserve only the remainder of total output once", t => {
	const { f, send } = setup(t);
	send([]);
	const signed = [item(1), item(2)];
	const text = " visible".repeat(700);
	addSigned(f, signed, { output: 1000, reasoning: 0 }, text);
	const message = { type: "message", role: "assistant", content: [{ type: "output_text", text }] };
	const count = feedbackFor({}, route).countText;
	const visible = measure({ input: [message] }, route.api, count);
	assert.equal(send([...signed, message]), visible + 1000 - count(text));
	assert.equal(send(signed), 1000);
	const longer = { ...message, content: [{ type: "output_text", text: text + " extra".repeat(1600) }] };
	assert(send([...signed, longer]) >= measure({ input: [longer] }, route.api, count));
});

test("a signed final answer stays unmodified on projection and preserves its billed allowance", t => {
	const { f, send } = setup(t);
	send([]);
	const text = " visible".repeat(700);
	addSigned(f, [item(1)], { output: 1000 }, text);
	f.entries.at(-1).message.content[1].textSignature = JSON.stringify({v:1,id:"msg_tag",phase:"final_answer"});
	const projected = f.project().find(m => m.role === "assistant").content[1].text;
	assert.equal(projected, text);
	const message = { type: "message", role: "assistant", content: [{type:"output_text",text:projected}] };
	const count = feedbackFor({},route).countText;
	assert.equal(send([item(1),message]), measure({input:[message]},route.api,count) + 1000 - count(text));
});

const message = "This model's maximum context length is 160000 tokens. However, you requested 179000 tokens (51000 in the messages, 128000 in the completion).";
function refusal(statuses, options = {}) {
	const payload = options.payload ?? { model: route.model, input: [], max_output_tokens: 128000 };
	const attempt = attemptFor(route, payload, options.retry ?? false);
	attempt.statuses.push(...statuses);
	if (options.mutate) payload.input.push({ role: "user", content: "late insertion" });
	const error = { code: "context_length_exceeded", type: "invalid_request_error", message, ...options.error };
	const response = {
		...route, role: "assistant", stopReason: "error", content: [],
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
		errorMessage: "proxy API error (400): " + JSON.stringify({error}), ...options.response,
	};
	return confirmedRefusal(attempt, response);
}

test("retry requires an unambiguous rejection of this exact request, before any output", () => {
	const valid = refusal([400]);
	assert.equal(valid.fit.value, 109000);
	assert.equal(valid.input, 51000);
	assert.equal(valid.window, 160000);
	for (const statuses of [[], [401], [429], [503], [200], [400, 400], [503, 400], [422]])
		assert.equal(refusal(statuses), undefined);
	for (const response of [{ model: "another" }, { provider: "another" }, { stopReason: "aborted" },
		{ content: [{type:"text",text:"partial"}] }, { usage: {input:5, output:0,totalTokens:5} },
		{ errorMessage: message }]) assert.equal(refusal([400], {response}), undefined);
	assert.equal(refusal([400], { error:{code:"something_else"} }), undefined);
	assert.equal(refusal([400], { retry:true }).fit, undefined);
	assert.equal(refusal([400], { mutate:true })?.fit, undefined);
	for (const payload of [{}, {max_tokens:128000}, {max_output_tokens:8192},
		{max_tokens:128000,max_output_tokens:128000}]) assert.equal(refusal([400], {payload})?.fit, undefined);
	for (const text of [message.replace("179000","180000"), message.replace("160000","52000"),
		message.replace("160000","50000"), message.replace("160000","179000"), "input too long",
		"example: " + message]) assert.equal(refusal([400], {error:{message:text}})?.fit, undefined);
	const input = refusal([400], {error:{message:"Input length (301100) exceeds model's maximum context length (272000)"}});
	assert.deepEqual(input, {input:301100,window:272000});
});

test("observed input is evidence on this endpoint and branch, with no hard cap on later inputs", t => {
	const { f } = setup(t);
	const send = (input, reported, refusal) => {
		const active = {...route, baseUrl:f.host.endpoint};
		f.project();
		const body = { model: route.model, input: [{role:"user", content:input}], max_output_tokens:128000 };
		assert.deepEqual(f.rt.admit(f.host, body, active), body);
		f.rt.requestFinished(!refusal,reported,refusal);
	};
	f.host.endpoint = "https://example.invalid/v1";
	send("first",155000);
	f.add("user","next");
	send("second",160000,{window:159000});
	send(" text".repeat(170000),170000);
	f.reset();
	assert.match(f.rt.info(f.host), /largest reported input 170000/);
	assert.match(f.rt.info(f.host), /last refusal.*160000.*159000/);
	const branch = f.entries.pop();
	f.reset();
	assert.match(f.rt.info(f.host), /largest reported input 155000/);
	assert.doesNotMatch(f.rt.info(f.host), /last refusal/);
	f.entries.push(branch);
	f.host.endpoint = "https://other.invalid/v1";
	assert.doesNotMatch(f.rt.info(f.host), /last refusal|largest reported input|reported input 170000/);
});
