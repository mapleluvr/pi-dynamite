import assert from "node:assert/strict";
import test from "node:test";
import { rmSync } from "node:fs";
import { fixture } from "./fixture-session.mjs";
import { occupancy, retentionWeight, sizingFor } from "../src/occupancy.ts";
import { materialCounter } from "../src/material.ts";
import { changeRouteSetting } from "../src/route-settings.ts";
import { normalizeConfig, writeConfig } from "../src/config.ts";

const route = { provider: "relay", api: "openai-responses", model: "gpt-6.3-astra", contextWindow: 272000 };
const google = { provider: "relay", api: "google-generative-ai", model: "gemini-4-neon" };
const usage = (input, reasoning, visible = 15) =>
	({ input, cacheRead: 0, cacheWrite: 0, output: reasoning + visible, reasoning, totalTokens: input + reasoning + visible });
const item = id => ({ type: "reasoning", id, encrypted_content: "x".repeat(12000) });
const signed = id => ({ type: "thinking", thinkingSignature: JSON.stringify(item(id)), thinking: "summary" });
const call = { type: "toolCall", name: "read", id: "call|fc_one", arguments: {} };
const dropped = (...ids) => [{ type: "openai_input_transformations", details: {
	transformations: ids.map(id => ({ id, type: "reasoning", action: "removed", reason: "prefix_mismatch" })),
} }];
const reply = (route, content, raw, diagnostics) => ({
	...route, role: "assistant", content, usage: raw, stopReason: "toolUse", diagnostics,
});

test("model/provider/API switches discard both summaries and opaque units, never the visible answer", () => {
	for (const original of [route, google]) {
		const m = reply(original, [signed("rs_old"), { type: "text", text: "kept" }, call], usage(30000, 3000));
		for (const change of [{ model: "other" }, { provider: "other" }, { api: "anthropic-messages" }]) {
			const count = materialCounter({ ...original, ...change }, s => s.length);
			assert.equal(count(m, { output: { total: 3015, reasoning: 3000 } }), count({ ...m, content: m.content.slice(1) }));
		}
	}
});

function stream(active = route, config = {}) {
	const view = { feedbackModel: active, contextWindow: active.contextWindow, usage: () => undefined, endpoint: "test" };
	const size = sizingFor(config, view, import.meta.dirname);
	const records = [], messages = [], owners = [], visible = [], byId = new Map();
	const add = message => {
		const entryId = "e" + messages.length;
		byId.set(entryId, { message, id: entryId, parentId: owners.at(-1)?.[0] ?? null });
		visible.push({ entryId, messages: [message] });
		owners.push([entryId]);
		messages.push(message);
	};
	add({ role: "user", content: " ok".repeat(12000) });
	const read = (s = size) => occupancy(view, { visible, byId, state: {}, protectedIds: new Set(["e1"]) }, s,
		{ messages, owners, toolSlots: new Map(), omittedEntries: [] }, records, true);
	const finish = (m, input = []) => {
		const meter = read().prepare(messages)({ input })(m);
		records.push({ type: "admission", outcome: "sent", meter: JSON.parse(JSON.stringify(meter)), atHostEntryId: owners.at(-1)[0] });
		add(m);
		return meter;
	};
	const weight = () => retentionWeight(size, records, [...byId.values()])(messages[1], "e0");
	return { read, messages, records, finish, weight, add, size, view };
}

test("separate wire-bound replay, reported removal and unconfirmed retention even on a cache hit", () => {
	const s = stream();
	s.finish(reply(route, [signed("rs_a"), signed("rs_b"), call], usage(12000, 3000)));
	const answer = (diagnostics, items) => s.finish(reply(route, [call],
		{...usage(15000, 0),input:1,cacheRead:14999},diagnostics),items).retention;
	const report = answer(dropped("rs_a"),[item("rs_a"),item("rs_b")]);
	assert.equal(report.bound,2);
	assert.equal(report.removed,1);
	assert.equal(report.partial,1);
	const silent = answer(undefined,[item("rs_a"),item("rs_b")]);
	assert.equal(silent.bound,2);assert.equal(silent.removed,0);
	assert.equal(answer(dropped("rs_b"),[item("rs_a")]).bound,0);
	assert.equal(answer(dropped("rs_a"),[item("rs_a"),item("rs_a"),item("rs_b")]).bound,0);
});

test("compare the previous prepared Responses input across appends, rewrites and missing evidence", () => {
	const s = stream();
	const start = [{ role: "user", content: "sensitive input" }];
	const a = s.finish(reply(route, [signed("rs_a"), call], usage(15000, 100)), start);
	assert.equal(a.inputPrefix?.items, 1);
	assert.equal(a.inputPrefix.previous, undefined);
	const input = [...start, item("rs_a")];
	const b = s.finish(reply(route, [call], usage(16000, 0), dropped("rs_a")), input);
	assert.equal(b.inputPrefix.previous, "unchanged");
	assert.equal(b.retention.removed, 1);
	assert(!JSON.stringify(b).includes("sensitive input"));
	assert(!JSON.stringify(b).includes("rs_a"));
	const c = s.finish(reply(route, [call], usage(17000, 0)), [start[0], item("rs_b")]);
	assert.equal(c.inputPrefix.previous, "changed");
	assert.equal(s.finish(reply(route, [call], usage(15000, 0)), start).inputPrefix.previous, "changed");
	s.add(reply(route, [call], usage(15500, 0)));
	assert.equal(s.finish(reply(route, [call], usage(16000, 0)), input).inputPrefix.previous, undefined);
	assert.equal(s.read().ledger().unchangedInputs, 1);
	assert.equal(s.read().ledger().changedInputs, 2);
});

test("branch accounting keeps raw cache usage, observed rewrite landings and comparable replay denominators separate", () => {
	const s = stream();
	s.finish(reply(route, [signed("rs_a"), call], usage(15000, 0)));
	const b = s.finish(reply(route, [call], {...usage(18000, 0), input:500, cacheRead:17000, cacheWrite:500},
		dropped("rs_a")), [item("rs_a")]);
	s.records[1].meter.cleanup = {applied:true, trigger:30000, goal:16000, before:30300, projected:18100};
	assert.equal(b.retention.removed, 1);
	s.add(reply(route,[call],usage(7000,0))); // no bound admission
	s.finish(reply(route,[call],{output:7})); // no usable input
	const rows = s.read().ledger();
	assert.equal(rows.samples, 2);
	assert.equal(rows.matched, 3);
	assert.equal(rows.prompt, 33000);
	assert.equal(rows.cacheRead, 17000);
	assert.equal(rows.cacheWrite, 500);
	assert.equal(rows.fresh, 15500);
	assert.equal(rows.output, 30);
	assert.equal(rows.applications, 1);
	assert.equal(rows.landingPrompt, 18000);
	assert.equal(rows.landingFresh, 500);
	assert.equal(rows.bound, 1);
	assert.equal(rows.removed, 1);
	const away = sizingFor({}, {...s.view,endpoint:"elsewhere"}, import.meta.dirname);
	assert.equal(s.read(away).ledger().matched, 0);
	delete s.records[1].meter.retention.bound;
	assert.equal(s.read().ledger().removed, 0, "legacy samples lack the denominator");
	s.messages[2].usage.input = 9;
	assert.equal(s.read().ledger().samples, 1, "a changed reply is no longer the observed one");
});

test("a quarantined input does not erase independently plausible signed output; bogus output stays isolated", () => {
	for (const model of [google, route]) {
		for (const r of [3000, 120000]) {
			const s = stream(model);
			const content = model === google ? [{ ...call, thoughtSignature: "Q".repeat(14000) }] : [signed("rs_a"), call];
			const before = s.read().tokens;
			const meter = s.finish(reply(model, content, usage(500000, r)));
			assert.equal(meter.calibration.raw, false);
			assert.equal(s.read().tokens - before, s.weight());
			assert.equal(s.weight() >= 3000, r === 3000);
		}
	}
});

test("a bound reply can corroborate its signed output even without usable prompt counters", () => {
	for (const model of [google, route]) {
		const s = stream(model);
		const content = model === google ? [{ ...call, thoughtSignature: "Q".repeat(14000) }] : [signed("rs_a"), call];
		const meter = s.finish(reply(model, content, { output: 3015, reasoning: 3000 }));
		assert.equal(meter.calibration.raw, false);
		assert.equal(meter.calibration.output?.reasoning, 3000);
		assert.equal(s.read().signedTokens, 3000);
		assert.equal(s.read().foreignSteps, 0);
		const away = sizingFor({}, { ...s.view, feedbackModel: { ...model, provider: "other" } }, import.meta.dirname);
		assert.equal(s.read(away).signedTokens, 0);
		assert.equal(s.read(away).foreignSteps, 1);
	}
});

test("native legacy Gemini recovers bounded reasoning from original signed steps, never unsigned or edited values", () => {
	const s = stream(google);
	const m = reply(google, [{ ...call, thoughtSignature: "Q".repeat(14000) }], usage(90000, 3000));
	s.add(m);
	const view = s.read();
	assert(s.weight() >= 3000);
	assert.equal(view.weight(m), s.weight());
	assert(view.weight({ ...m, usage: usage(90000, 500000) }) < 50);
	for (const change of [{ content: [call] }, { usage: usage(90000, 90000) }, { usage: { output: 3015, reasoning: 3000 } }])
		assert(s.size.weight({ ...m, ...change }) < 50);
});

test("only complete, unambiguous wire-bound removals affect the next estimate; repeated receipts never compound", () => {
	for (const api of ["openai-responses", "openai-codex-responses"]) {
		for (const mode of ["whole", "partial", "nested", "id reuse", "changed", "unknown"]) {
			const active = { ...route, api };
			const s = stream(active);
			const a = reply(active, [signed("rs_a"), signed("rs_b"), call], usage(s.read().tokens, 3000));
			s.finish(a);
			const full = s.read().tokens;
			const items = [item("rs_a"), item("rs_b")];
			if (mode === "nested") items[1] = { type: "function_call", arguments: { reasoning: item("rs_b") } };
			if (mode === "id reuse") items.push(item("rs_a"));
			if (mode === "changed") items[1].encrypted_content += "X";
			const diag = mode === "unknown" ? dropped("rs_x") : mode === "partial" ? dropped("rs_a") : dropped("rs_a", "rs_b");
			const loss = mode === "whole" ? 3000 : 0;
			const b = reply(active, [call], usage(full - loss, 0), diag);
			const receipt = s.finish(b, items);
			assert.equal(receipt.calibration.raw, true, mode);
			assert.equal(s.read().weight(a), s.size.weight(a, { output: { total: 3015, reasoning: 3000 } }) - loss, mode);
			assert.equal(s.weight(), s.read().weight(a));
			const next = s.read().tokens;
			s.finish(reply(active, [call], usage(next, 0), diag), items);
			assert.equal(s.read().tokens, next + s.size.weight(b));
			assert.equal(s.read().weight(a), s.weight());
			if (loss) {
				s.finish(reply(active, [call], usage(s.read().tokens + loss, 0)), items);
				assert(s.weight() >= 3000);
				assert.equal(s.read().state, "aligned");
			}
		}
	}
});

test("switching away resets the route anchor, returning reuses native step evidence, not stale removals", () => {
	const s = stream();
	const a = reply(route, [signed("rs_a"), call], usage(s.read().tokens, 3000));
	s.finish(a);
	s.finish(reply(route, [call], usage(s.read().tokens - 3000, 0), dropped("rs_a")), [item("rs_a")]);
	assert(s.weight() < 50);
	const away = sizingFor({}, { ...s.view, feedbackModel: google }, import.meta.dirname);
	assert(s.read(away).weight(a) < 50);
	s.add(reply(google, [call], usage(100000, 5000)));
	assert(s.weight() >= 3000);
	assert.equal(s.read().accepted, undefined);
});

test("a plausible input does not validate inflated opaque units, or let output outliers move the tail", () => {
	for (const active of [google, route]) {
		const s = stream(active);
		const content = active === google ? [{ ...call, thoughtSignature: "Q".repeat(14000) }] : [signed("rs_a"), call];
		s.finish(reply(active, content, usage(s.read().tokens, 120000)));
		assert(s.weight() < 50);
	}
});

test("the visible share of a released Google step uses the same output split, even for large calls", async () => {
	const { releaseReasoning } = await import("../src/google-reasoning.ts");
	const s = stream(google);
	const m = reply(google, [{ ...call, thoughtSignature: "Q".repeat(14000) }], usage(500000, 3000, 56));
	s.finish(m);
	const released = releaseReasoning(m);
	const view = s.read();
	view.bind({ messages: [released], owners: [["e1"]] });
	assert.equal(view.weight(m) - view.weight(released), 3000);
	const weigh = retentionWeight(s.size, s.records,
		[{ id: "e1", message: m, parentId: "e0" }]);
	assert.equal(weigh(released, "e0"), 56);
	const edited = { ...released, content: [{ ...released.content[0], arguments: { path: "changed ".repeat(500) } }] };
	assert(weigh(edited, "e0") > 400);
});

test("GPT protected-tail risk batches a small prefix rewrite for up to three confirmed responses", () => {
	const s = stream();
	const m = reply(route, [signed("rs_a"), call], usage(s.read().tokens, 3000));
	s.finish(m);
	const proposal = { messages: [{ role: "user", content: " ok".repeat(11600) }, m], owners: [["e0"], ["e1"]], toolSlots: new Map() };
	for (let i = 0; i <= 3; i++) {
		const read = s.read();
		const alt = { ...proposal, messages: [...proposal.messages, ...s.messages.slice(2)] };
		read.bind(alt);
		const p = read.prefixReview(alt);
		assert.equal(p.exposed, 3000);
		assert.equal(p.held, i < 3);
		assert.deepEqual(read.prefixReview(alt), p, "retry must not age the batch");
		assert.equal(read.prefixReview(alt, read.tokens + 10).held, false);
		const stored = read.prepare(s.messages, p)({ input: [item("rs_a")] })(reply(route, [call], usage(read.tokens, 0)));
		assert.deepEqual(stored.prefixReview, p);
		s.records.push({ type: "admission", outcome: "sent", meter: stored, atHostEntryId: "e" + (s.messages.length - 1) });
		s.add(reply(route, [call], usage(read.tokens, 0)));
	}
	const large = { ...proposal, messages: [{ role: "user", content: "short" }, ...s.messages.slice(1)] };
	assert.equal(s.read().prefixReview(large).held, false);
});

test("route replay choice is isolated, round trips, and can be reset independently of admission", () => {
	const base = normalizeConfig({ tokenProfiles: [{ ...route, trustReasoningOutput: false }] }).config;
	const changed = changeRouteSetting(base, route, "reasoningReplay", "Current turn");
	const saved = normalizeConfig(changed).config;
	assert.equal(saved.tokenProfiles[0].reasoningReplay, "current_turn");
	assert.equal(changeRouteSetting(saved, route, "reasoningReplay", "Default").tokenProfiles[0].trustReasoningOutput, false);
	assert.throws(() => changeRouteSetting(saved, google, "reasoningReplay", "Current turn"));
	assert(normalizeConfig({ tokenProfiles: [{ ...route, reasoningReplay: "all" }] }).warnings.length);
});

test("current_turn forecasts previous user turns only; route default sends no override", t => {
	const f = fixture();
	t.after(() => { f.rt.shutdown(); rmSync(f.agentDir, { recursive: true, force: true }); });
	f.host.feedbackModel = route;
	f.add("user", "task");
	for (const replay of [undefined, "current_turn"]) {
		writeConfig(f.agentDir, { ...f.cfg, tokenProfiles: [{ ...route, reasoningReplay: replay }] });
		const payload = { model: route.model, input: [{ role: "user", content: "task" }], reasoning: { effort: "high" } };
		f.project();
		const sent = f.rt.admit(f.host, payload, { ...route, contextWindow: 272000, maxTokens: 10000 });
		assert.equal(sent.reasoning.context, replay);
		assert.equal(payload.reasoning.context, undefined);
		assert.equal(sent.reasoning.effort, "high");
		f.rt.requestFinished(true);
	}
	const s = stream(route, { tokenProfiles: [{ ...route, reasoningReplay: "current_turn" }] });
	const a = reply(route, [signed("rs_a"), call], usage(s.read().tokens, 3000));
	s.finish(a);
	assert(s.weight() >= 3000);
	s.add({ role: "toolResult", content: "result" });
	assert(s.read().weight(a) >= 3000);
	s.add({ role: "user", content: "next input" });
	assert(s.read().weight(a) < 50);
	assert(s.weight() < 50);
});
