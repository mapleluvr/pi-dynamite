import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, rmSync } from "node:fs";
import { normalizeConfig, writeConfig } from "../src/config.ts";
import { routeCategory } from "../src/route-settings.ts";
import { feedbackFor } from "../src/feedback.ts";
import { occupancy, sizingFor } from "../src/occupancy.ts";
import { fixture } from "./fixture-session.mjs";

const model = { provider: "proxy", model: "gpt-6.3-astra", api: "openai-responses" };
function session(t) {
	const f = fixture();
	t.after(() => {
		f.rt.shutdown();
		rmSync(f.agentDir, { recursive: true, force: true });
	});
	f.host.feedbackModel = model;
	f.host.endpoint = "https://example.test/private-key";
	f.host.usage = () => ({ tokens: 490486, percent: 180, contextWindow: 272000 });
	f.add("user", "start");
	return f;
}
const status = (f) => f.rt.status(f.host).occupancy;
const usage = (input, output = 20, reasoning = 0) => ({
	input,
	output,
	reasoning,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: input + output,
});
function complete(f, raw, text = "ok", ok = true) {
	const input = f.project().map((m) => ({ role: m.role, content: m.content[0].text }));
	const route = { ...model, baseUrl: f.host.endpoint, contextWindow: 272000, maxTokens: 128000 };
	f.rt.admit(f.host, { model: model.model, input }, route);
	const reply = {
		role: "assistant",
		...model,
		stopReason: ok ? "stop" : "error",
		content: [{ type: "text", text }],
		usage: raw,
	};
	const receipt = f.rt.requestFinished(ok, ok ? raw.input : undefined, undefined, reply);
	f.add("assistant", "", reply);
	return receipt;
}

test("obsolete profile flag is inert, including on the next save; independent controls survive", (t) => {
	const f = session(t);
	for (const trustUsage of [true, false, "invalid"]) {
		const profile = {
			...model,
			trustReasoningOutput: false,
			encoding: "o200k_base",
			hardInputTokens: 160000,
			imageReserveTokens: "pause",
		};
		const { config, warnings } = normalizeConfig({ tokenProfiles: [{ ...profile, trustUsage }] });
		assert.deepEqual(warnings, []);
		const direct = writeConfig(f.agentDir, { ...config, tokenProfiles: [{ ...profile, trustUsage }] });
		assert.doesNotMatch(readFileSync(direct, "utf8"), /trustUsage/);
		assert.ok(!("trustUsage" in config.tokenProfiles[0]));
		assert.deepEqual(JSON.parse(JSON.stringify(config.tokenProfiles[0])), profile);
		assert.doesNotMatch(readFileSync(writeConfig(f.agentDir, config), "utf8"), /trustUsage/);
		assert.doesNotMatch(JSON.stringify(routeCategory(config, { ...model, contextWindow: 272000 })), /Usage Delta/);
		assert.equal(feedbackFor(config, model).countText("hello"), 1);
	}
});

test("neither Pi retry estimates nor a single distorted receipt release a queued entry", (t) => {
	const f = session(t);
	writeConfig(f.agentDir, { ...f.cfg, threshold: { mode: "tokens", tokens: 15000 } });
	complete(f, usage(500));
	for (let i = 0; i < 5; i++) {
		f.add("user", "keep");
		complete(f, usage(530 + i * 30));
	}
	f.rt.reduce([{ kind: "message", ordinal: 1 }], "user", f.host);
	f.add("user", "next");
	assert.match(JSON.stringify(f.project()), /start/);
	assert.equal(status(f).state, "aligned");
	const receipt = complete(f, usage(288004));
	assert.equal(receipt.reportedInput, 288004);
	assert.equal(status(f).state, "watch");
	assert.ok(status(f).tokens < 2000);
	const before = status(f);
	f.reset();
	assert.deepEqual(status(f), before);
	for (let i = 0; i < 4; i++) {
		assert.match(JSON.stringify(f.project()), /start/);
		complete(f, usage(0), "", false);
		assert.deepEqual(status(f), before);
	}
	assert.match(f.rt.info(f.host), /adaptive.*watch/i);
	assert.match(f.rt.info(f.host), /reported 288004 · excluded/);
	assert.match(f.rt.info(f.host), /raw provider usage: largest reported input 288004/);
	assert.doesNotMatch(f.rt.info(f.host), /accepted input 288004/);
	assert.doesNotMatch(f.rt.info(f.host), /gain 1×|±512/);
	assert.equal(f.rt.status(f.host).queue.count, 1);
	f.add("user", " real".repeat(17000));
	assert.doesNotMatch(JSON.stringify(f.project()), /"text":"\[#1\] start"/);
});

test("confirmed anchors follow the actual reply and loadout; no inherited trust on a sibling or new endpoint", (t) => {
	const f = session(t);
	complete(f, usage(500));
	f.add("user", "more");
	complete(f, usage(540));
	assert.equal(status(f).state, "aligned");
	assert.match(f.rt.info(f.host), /reported 540 · accepted 540/);
	f.host.endpoint += "/new";
	assert.equal(status(f).state, "learning");
	f.host.endpoint = "https://example.test/private-key";
	f.host.feedbackScope = "different tool set";
	assert.equal(status(f).state, "learning");
	delete f.host.feedbackScope;
	f.entries.at(-1).message.content[0].text = "sibling";
	assert.equal(status(f).state, "learning");
	assert.doesNotMatch(f.rt.info(f.host), /private-key/);
});

test("changing only the endpoint between planning and admission cannot seed the wrong route", (t) => {
	const f = session(t);
	const input = f.project().map((m) => ({ role: m.role, content: m.content[0].text }));
	const route = { ...model, baseUrl: "https://elsewhere.test", contextWindow: 272000, maxTokens: 128000 };
	assert.throws(() => f.rt.admit(f.host, { model: model.model, input }, route), /changed during projection/);
	assert.equal(f.rt.lastTransport(f.host), undefined);
});

test("developer instructions and incremental Responses tool declarations contribute once to fixed overhead", (t) => {
	const f = session(t);
	const sizing = sizingFor(f.cfg, f.host, f.agentDir);
	const meter = occupancy(f.host, { visible: [], state: {} }, sizing, { messages: [], toolSlots: new Map() }, [], true);
	const intro = "system ".repeat(800);
	const tools = [{ name: "task", description: "body ".repeat(2000) }];
	const payload = {
		input: [
			{ role: "developer", content: intro },
			{ type: "additional_tools", tools },
			{ role: "user", content: "skip ".repeat(5000) },
		],
	};
	const receipt = meter.prepare([])(payload)({ ...model, role: "assistant", stopReason: "stop", usage: usage(2820) });
	assert.equal(receipt.fixed, sizing.count(intro) + sizing.count(JSON.stringify(tools)));
});

test("response-bound correction also scales opaque reasoning; a quarantined reply cannot add bogus output", (t) => {
	const f = session(t);
	const make = (u, code) => ({
		...model,
		role: "assistant",
		stopReason: "toolUse",
		usage: u,
		content: [
			{ type: "thinking", thinking: "", thinkingSignature: "opaque" },
			{ type: "toolCall", name: "codemode", id: "a|ctc_1", arguments: { code } },
		],
	});
	const code = " ok".repeat(41);
	const sizing = sizingFor(f.cfg, f.host, f.agentDir);
	const prompt = { role: "user", content: " ok".repeat(10000) };
	const before = { messages: [prompt], owners: [["e1"]], toolSlots: new Map(), omittedEntries: [] };
	const empty = { visible: [], state: {} };
	const initial = occupancy(f.host, empty, sizing, before, [], true);
	const score = (reply, cost, accepted) => {
		const meter = initial.prepare([prompt])({})(reply);
		const records = [{ type: "admission", outcome: "sent", atHostEntryId: "e1", meter }];
		const snapshot = {
			visible: [{ entryId: "e2", messages: [reply] }],
			byId: new Map([["e2", { parentId: "e1" }]]),
			state: {},
		};
		const after = { ...before, messages: [prompt, structuredClone(reply)], owners: [["e1"], ["e2"]] };
		const view = occupancy(f.host, snapshot, sizing, after, records, true);
		assert.equal(view.tokens - meter.calibration.input, cost);
		assert.equal(view.accepted, accepted);
		assert.equal(view.entries[0].messages[0].usage, undefined);
		// Only use the source matched by the journal, never a different
		// extension's copy of its usage in the context hook.
		const changed = { ...after, messages: [prompt, { ...reply, usage: usage(10009, 70000, 69000) }] };
		assert.equal(occupancy(f.host, snapshot, sizing, changed, records, true).tokens, view.tokens);
		const unbound = occupancy(f.host, snapshot, sizing, after, [], true);
		assert.equal(unbound.tokens, 10009 + 41 + 11);
		assert.equal(reply.usage.cacheRead, 0);
	};
	score(make(usage(19017, 118, 15), code), 41 + 11 + 8, 10009);
	score(make(usage(288004, 128000, 127946), code), 41 + 11);
	score(make(usage(10009, 128000, 100000), code), 41 + 11);
});

test("legacy signed output without calibration cannot displace the protected tail or trigger pressure", (t) => {
	const f = session(t);
	const prior = {
		...model,
		stopReason: "stop",
		usage: usage(155000, 127000, 126985),
		content: [
			{ type: "thinking", thinking: "", thinkingSignature: "legacy" },
			{ type: "text", text: "ok" },
		],
	};
	f.add("assistant", "", prior);
	f.add("user", "follow-up");
	const legacy = status(f);
	assert.equal(legacy.state, "learning");
	assert.ok(legacy.tokens < 100);
	f.entries[1].message.usage = undefined;
	assert.deepEqual(status(f), legacy);
});

test("incomplete, inconsistent or inflated first observations cannot seed a trusted anchor", (t) => {
	for (const u of [{ input: 140000 }, { ...usage(900), totalTokens: 501 }, usage(150000)]) {
		const f = session(t);
		complete(f, u);
		assert.ok(status(f).tokens < 100);
		assert.notEqual(status(f).state, "aligned");
	}
});
