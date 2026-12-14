import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture-session.mjs";
import { writeConfig } from "../src/config.ts";
import { measure, MARKER } from "../src/admission.ts";
const route = { provider: "example", model: "model", api: "openai-completions" };
function source(n = 6) {
	const f = fixture();
	f.add("user", "CURRENT QUESTION");
	const step = () => {
		const id = "read-" + f.entries.length;
		f.add("assistant", "", {
			content: [{ type: "toolCall", id, name: "read", arguments: { path: "file" } }],
			stopReason: "toolUse",
		});
		f.add("toolResult", "token-evidence-" + id + " " + "text ".repeat(1700), {
			toolName: "read",
			toolCallId: id,
		});
	};
	for (let i = 0; i < n; i++) step();
	function config(target = 7200, hard = 12000) {
		writeConfig(f.agentDir, {
			...f.cfg,
			threshold: { mode: "tokens", tokens: target },
			tokenProfiles: [{ ...route, encoding: "o200k_base", hardInputTokens: hard }],
		});
	}
	config();
	function wire() {
		const visible = f.project();
		return {
			model: "model",
			tools: [{ name: "read" }],
			messages: [
				{ role: "system", content: "RULES" },
				...visible.map((m) => {
					if (m.role === "assistant")
						return {
							role: m.role,
							content: m.content[0].text,
							tool_calls: m.content.filter((c) => c.type === "toolCall").map((c) => ({
								id: c.id, type: "function",
								function: { name: c.name, arguments: JSON.stringify(c.arguments) },
							})),
						};
					if (m.role === "toolResult")
						return { role: "tool", tool_call_id: m.toolCallId, content: m.content[0].text };
					return { role: m.role, content: m.content };
				}),
			],
		};
	}
	const send = (body = wire()) =>
		f.rt.admit(f.host, body, { ...route, contextWindow: 20000, maxTokens: 1024 });
	function round() {
		const sent = send();
		f.rt.requestFinished(true);
		return sent;
	}
	return { f, config, step, wire, send, round };
}
test("initial oversized history and fork need explicit authorization; resumed cut is stable and recoverable", () => {
	const { f, wire, send, round, step } = source();
	const before = structuredClone(f.entries);
	assert.throws(() => send(), /ctx-takeover/);
	assert.throws(() => send(), /ctx-takeover/);
	f.rt.authorizeCut(f.host);
	const result = round();
	const sent = JSON.stringify(result);
	assert(sent.includes(MARKER));
	assert(sent.includes("CURRENT QUESTION") && sent.includes("RULES"));
	assert(!sent.includes("token-evidence-read-1 "));
	assert.deepEqual(f.entries, before);
	f.reset();
	step();
	const next = round();
	assert.deepEqual(next.messages.slice(0, -2), result.messages);
	const reader = f.rt.reader(f.host);
	const hits = reader.search({ query: "token-evidence-read-1 ", mode: "exact", includeResident: false }).hits;
	assert.equal(hits[0].resident, false);
	assert.equal(
		reader.expand({ tag: 3, tokenLimit: 512 }).text,
		reader.expand({ id: hits[0].id, version: hits[0].version, tokenLimit: 512 }).text,
	);
	f.entries[2].message.content[0].text = "MUTATED";
	assert.throws(() => wire(), /source/i);
	f.rt.shutdown();
});
test("target alone, exact capacity, one over, repeated emergency, required tail too large", () => {
	const { f, wire, round, step, config } = source(0);
	round();
	for (let i = 0; i < 5; i++) step();
	const body = wire();
	const size = measure(body, "openai-completions", (text) => Array.from(text).length);
	assert(size > 30000);
	config(5000);
	const result = round();
	assert(!JSON.stringify(result).includes(MARKER));
	const input = f.rt.lastEstimate;
	config(5000, input);
	assert.deepEqual(round(), result);
	config(5000, input - 1);
	const revised = round();
	assert(JSON.stringify(revised).includes(MARKER));
	assert(f.rt.lastEstimate <= 5000);
	for (let i = 0; i < 4; i++) step();
	const again = round();
	assert.equal(JSON.stringify(again).split(MARKER).length, 2);
	assert.equal(again.messages.filter((m) => m.role === "tool").length, 2);
	config(500, 1000);
	assert.throws(() => round(), /tail|mandatory/i);
	f.rt.shutdown();
});
test("do not publish pressure edits if admission is blocked; revalidate same-leaf content and configuration", (t) => {
	const { f, wire, config, send, round, step } = source(0);
	t.after(() => f.rt.shutdown());
	round();
	for (let i = 0; i < 5; i++) step();
	f.rt.reduce([{ kind: "message", ordinal: 3 }], "model", f.host);
	config(4000, 12000);
	f.host.usage = () => ({ tokens: 10000, contextWindow: 20000 });
	const blocked = wire();
	assert(!JSON.stringify(blocked).includes("token-evidence-read-1 "));
	assert.throws(() => send({ ...blocked, tools: [{ blob: "xx ".repeat(15000) }] }), /tail|mandatory|limit/);
	assert.equal(f.rt.status(f.host).queue.count, 1);
	const changed = wire();
	f.entries[2].message.content[0].text = "changed";
	assert.throws(() => send(changed), /changed/i);
	f.entries[2].message.content[0].text = "token-evidence-read-1 " + "text ".repeat(1700);
	const stale = wire();
	config(4400, 12000);
	assert.throws(() => send(stale), /changed/i);
	assert.equal(f.rt.status(f.host).queue.count, 1);
	round();
	assert.equal(f.rt.status(f.host).queue.count, 0);
});
test("authorized conversion first tries queued edits before truncating an unmanaged branch", (t) => {
	const { f, round, config } = source(5);
	t.after(() => f.rt.shutdown());
	config(10000, 12000);
	f.rt.reduce([{ kind: "message", ordinal: 3 }], "model", f.host);
	f.rt.authorizeCut(f.host);
	const sent = JSON.stringify(round());
	assert(!sent.includes(MARKER));
	assert(!sent.includes("token-evidence-read-1 "));
	assert.equal(f.rt.status(f.host).queue.count, 0);
});
test("late fixed input cannot force a cut ahead of ready changes; explicit flush restores admission", (t) => {
	const { f, wire, send, round, config, step } = source(0);
	t.after(() => f.rt.shutdown());
	round();
	for (let i = 0; i < 5; i++) step();
	f.rt.reduce([{ kind: "message", ordinal: 3 }], "model", f.host);
	config(10000, 11000);
	const late = () => ({ ...wire(), tools: [{ blob: " fixed".repeat(3100) }] });
	assert.match(JSON.stringify(late()), /token-evidence-read-1 /);
	assert.throws(() => send(late()), /ctx-flush/);
	assert.equal(f.rt.status(f.host).queue.count, 1);
	assert(f.rt.flush(f.host).ok);
	const result = JSON.stringify(send(late()));
	assert(!result.includes(MARKER));
	assert(!result.includes("token-evidence-read-1 "));
});
test("ready edits cover a measured deficit before an emergency cut", (t) => {
	const { f, wire, send, round, config, step } = source(0);
	t.after(() => f.rt.shutdown());
	round();
	for (let i = 0; i < 6; i++) step();
	f.rt.reduce([{ kind: "message", ordinal: 3 }], "model", f.host);
	config(9200, 10000);
	const sent = JSON.stringify(send(wire()));
	assert(!sent.includes(MARKER));
	assert(!sent.includes("token-evidence-read-1 "));
	assert.equal(f.rt.status(f.host).queue.count, 0);
});
test("keep system, reject late unknown content, stale authorization, server-side continuation and mixed pairs", () => {
	const { f, wire, round, send, config } = source();
	f.rt.authorizeCut(f.host);
	f.add("user", "new task");
	assert.throws(() => round(), /ctx-takeover/);
	config(2000, 4000);
	f.rt.authorizeCut(f.host);
	const mixed = wire();
	mixed.messages[3].tool_call_id = "wrong";
	assert.throws(() => send(mixed), /pair|call/i);
	assert.throws(() => send({ ...wire(), previous_response_id: "x" }), /server/i);
	assert.throws(
		() => send({ ...wire(), tools: [{ blob: "big ".repeat(15000) }] }),
		/tail|mandatory|ctx-takeover/i,
	);
	f.rt.shutdown();
});
