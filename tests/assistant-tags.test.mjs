import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture } from "./fixture-session.mjs";
import { SessionJournal } from "../src/journal.ts";
import { routeKey } from "../src/feedback.ts";
import { writeConfig } from "../src/config.ts";
import { project } from "../src/projection.ts";

const text = (text, phase) => ({
	type: "text",
	text,
	...(phase ? { textSignature: JSON.stringify({ v: 1, id: "msg_" + phase, phase }) } : {}),
});
const call = (id, source = "ok") => ({ type: "toolCall", id, name: "read", arguments: { source } });
const assistant = (...content) => ({ role: "assistant", content, stopReason: "stop" });
const result = (toolCallId) => ({
	role: "toolResult",
	toolName: "read",
	toolCallId,
	isError: false,
	content: [text("done")],
});
function show(messages, reducedEntries = new Set()) {
	return project({
		messages,
		visible: messages.map((m, i) => ({ entryId: "e" + i, ordinal: i + 44, messages: [m], boundary: false })),
		state: { committedBlocks: [], reducedEntries, reducedBlocks: new Set() },
		protectedIds: new Set(),
		boundaryIds: new Set(),
	}).messages;
}

test("one address per final answer: only a standalone last paragraph is a self-tag", () => {
	for (const [original, expected] of [
		["done", "done\n\n[#44]"],
		["done\n\n[#44]", "done\n\n[#44]"],
		["done\n\n[#9]", "done\n\n[#44]"],
		["done\r\n\r\n[#4]\r\n", "done\r\n\r\n[#44]\r\n"],
		["[#17] evidence: see [#5](doc)", "[#17] evidence: see [#5](doc)\n\n[#44]"],
		["see [#17]", "see [#17]\n\n[#44]"],
		["cited\n[#12]", "cited\n[#12]\n\n[#44]"],
		["example:\n\n" + "~~~\n[#5]\n~~~", "example:\n\n" + "~~~\n[#5]\n~~~\n\n[#44]"],
	]) {
		const source = assistant(text(original));
		const first = show([source]);
		assert.equal(first[0].content[0].text, expected);
		assert.equal(source.content[0].text, original);
		assert.deepEqual(show(first), first);
	}
});
test("exact payloads, code blocks and ineligible text get no suffix or new block", () => {
	const bodies = [
		'{"key":"[#7]"}',
		"[1,2]",
		'"only JSON"',
		"null",
		"41",
		"true",
		"~~~py\nprint(0)\n~~~",
		"Example\n\na\n\n~~~txt\n\n[#6]",
		"\u0060\u0060\u0060js\nalert(1)",
		"#!/bin/sh\necho OK",
		'<?xml version="1.0"?><root/>',
		'{"a":1}\n{"b":2}',
		"[#17]",
		"   ",
	];
	const inputs = [
		...bodies.map((x) => assistant(text(x))),
		assistant(),
		assistant({ type: "thinking", thinking: "x" }),
		assistant(text('{"a":'), text("1}")),
		assistant(text("part"), { type: "image", data: "abc" }),
	];
	assert.deepEqual(show(inputs), inputs);
});
for (const api of ["openai-responses", "openai-codex-responses"])
	test(api + ": preserve commentary, IDs, reasoning and unknown phases", () => {
		const commentary = text("[#46] Progress", "commentary"),
			reasoning = { type: "thinking", thinking: "", thinkingSignature: "sealed" };
		const source = { ...assistant(commentary, reasoning, text("done\n\n[#1]", "final_answer")), api };
		const [out] = show([source]);
		assert.deepEqual(out, { ...source, content: [commentary, reasoning, text("done\n\n[#44]", "final_answer")] });
		for (const t of [commentary, text("old"), text("what", "future"), { ...text("bad"), textSignature: "{" }]) {
			const m = { ...assistant(t), api };
			assert.deepEqual(show([m]), [m]);
		}
	});
test("complete reordered same-name groups carry original positions; no invented text on calls", () => {
	const a = { ...assistant(call("a"), call("b"), call("c")), stopReason: "toolUse" };
	const group = [a, result("a"), result("c"), result("b")];
	const out = show(group);
	assert.deepEqual(out[0], a);
	assert.deepEqual(
		out.slice(1).map((x) => x.content[0].text),
		["[#45] [call #44/1] done", "[#46] [call #44/3] done", "[#47] [call #44/2] done"],
	);
	assert.deepEqual(show(out), out);
	assert.match(show(group, new Set(["e2"]))[2].content[0].text, /^\[#46 omitted\] \[call #44\/3\]$/);
	for (const partial of [
		group.slice(0, -1),
		[a, result("a"), result("b"), result("b")],
		[a, result("c"), result("b"), result("z")],
	]) {
		const p = show(partial);
		assert.deepEqual(p[0], a);
		assert.doesNotMatch(JSON.stringify(p), /\[call #/);
	}
});
test("an applied call mark leaves only the native calls, even for marker-shaped commentary", () => {
	for (const parts of [
		[],
		[text("Progress", "commentary")],
		[text("[#44 omitted]", "commentary"), text("more commentary")],
	]) {
		const a = {
			...assistant(...parts, { type: "thinking", thinking: "hidden" },
				{ ...call("a"), thoughtSignature: "stale" }, call("b")),
			stopReason: "toolUse",
		};
		const source = [a, result("b"), result("a")];
		const before = structuredClone(source);
		const marks = new Set(["e0", "e1"]);
		const out = show(source, marks);
		assert.deepEqual(out[0].content, [call("a"), call("b")]);
		assert.equal(out[1].content[0].text, "[#45 omitted] [call #44/2]");
		assert.equal(out[2].content[0].text, "[#46] [call #44/1] done");
		assert.deepEqual(show(out, marks), out);
		assert.deepEqual(show(source)[0], a);
		assert.deepEqual(source, before);
	}
});

test("a missing result creates neither a synthetic speech nor a guessed reference", () => {
	const a = { ...assistant(call("a"), call("b")), stopReason: "toolUse" };
	assert.deepEqual(show([a, result("a")], new Set(["e0"]))[0], a);
	assert.equal(show([a, result("a")], new Set(["e0"]))[1].content[0].text, "[#45] done");
	const [plain] = show([assistant(text("old final"))], new Set(["e0"]));
	assert.deepEqual(plain.content, [text("[#44 omitted]")]);
});

test("upgrade freezes already admitted call markers only; the next model rebuilds them", (t) => {
	const f = fixture();
	t.after(() => f.rt.shutdown());
	for (const id of ["a", "b"]) {
		f.add("assistant", "", { content: [call(id)], stopReason: "toolUse" });
		f.add("toolResult", "done", { toolCallId: id, toolName: "read", isError: false });
	}
	f.add("user", "more");
	f.add("assistant", "done");
	const route = routeKey(f.host.feedbackModel);
	const j = new SessionJournal({ agentDir: f.agentDir, ...f.host.session() }, "1");
	j.append([
		{ type: "reduce", id: "old", atHostEntryId: "e6", timestamp: "t", op: "apply",
			targets: [{ kind: "message", entryId: "e1" }] },
		{ type: "admission", id: "admit", atHostEntryId: "e6", timestamp: "t",
			request: "old", legacyTagsThrough: null, route, outcome: "sent" },
	]);
	j.close();
	// Even a manual flush before the first upgraded request uses the new shape.
	f.rt.reduce([{ kind: "message", ordinal: 3 }], "model", f.host);
	assert(f.rt.flush(f.host).ok);
	const old = f.project();
	assert.deepEqual(old[0].content, [text("[#1 omitted]"), call("a")]);
	assert.deepEqual(old[2].content, [call("b")]);
	assert.equal(old[1].content[0].text, "[#2] [call #1] done");
	f.rt.requestPrepared(f.host, undefined, { route });
	f.rt.requestFinished(true);
	f.reset();
	f.add("user", "continue");
	assert.deepEqual(f.project().slice(0, 6), old);
	f.host.feedbackModel.model = "next";
	const rebuilt = f.project();
	assert.deepEqual(rebuilt[0].content, [call("a")]);
	assert.deepEqual(rebuilt[2].content, [call("b")]);
	f.rt.requestPrepared(f.host, undefined, { route: routeKey(f.host.feedbackModel) });
	f.rt.requestFinished(true);
	f.reset();
	assert.deepEqual(f.project(), rebuilt);
});

test("bindings survive hint settings, images, errors and reopen; args already supplies the call address", (t) => {
	const f = fixture();
	t.after(() => f.rt.shutdown());
	f.add("assistant", "", {
		content: [text("[#9] Progress", "commentary"), call("a", "word ".repeat(4300)), call("b")],
		stopReason: "toolUse",
	});
	f.add("toolResult", "id", { toolCallId: "a", toolName: "read", isError: false });
	f.add("toolResult", "", {
		toolCallId: "b",
		toolName: "read",
		isError: true,
		content: [{ type: "image", data: "abc", mimeType: "image/png" }],
	});
	const raw = structuredClone(f.entries);
	const out = f.project();
	assert.deepEqual(out[0], raw[0].message);
	assert.match(out[1].content[0].text, /^\[#2\] \[args #1\/1 /);
	assert.doesNotMatch(out[1].content[0].text, /\[call/);
	assert.match(out[2].content[0].text, /^\[#3\] \[call #1\/2\]/);
	assert.deepEqual(out[2].content[1], raw[2].message.content[0]);
	f.rt.requestPrepared(f.host, undefined, { route: routeKey(f.host.feedbackModel) });
	f.rt.requestFinished(true);
	f.reset();
	writeConfig(f.agentDir, { ...f.cfg, showTokenHints: false });
	assert.deepEqual(f.project(), out);
	f.host.feedbackModel.model = "other";
	assert.equal(f.project()[1].content[0].text, "[#2] [call #1/1] id");
	assert.deepEqual(f.entries, raw);
});
test("a later reuse of a call ID cannot erase an already delivered address", (t) => {
	const f = fixture();
	t.after(() => f.rt.shutdown());
	const append = () => {
		f.add("assistant", "", { content: [call("same")], stopReason: "toolUse" });
		f.add("toolResult", "ok", { toolCallId: "same", toolName: "read", isError: false });
	};
	append();
	const original = f.project();
	assert.equal(original[1].content[0].text, "[#2] [call #1] ok");
	f.rt.requestPrepared(f.host, undefined, { route: routeKey(f.host.feedbackModel) });
	f.rt.requestFinished(true);
	f.reset();
	append();
	const projected = f.project();
	assert.deepEqual(projected.slice(0, 2), original);
	assert.equal(projected.at(-1).content[0].text, "[#4] ok");
});
test("strict payloads survive projection; ordinary Markdown lists can end with an address", () => {
	for (const body of [
		"---\nkey: value\nitems: []",
		"diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -0,0 +1 @@\n+line",
		"*** Begin Patch\n*** End Patch",
		"a,b,c\n1,2,3\n4,5,6",
		"[build]\nversion = 42",
		"kind: sheet\nsize: 1",
	]) {
		const src = assistant(text(body));
		assert.deepEqual(show([src]), [src]);
	}
	const md = "[#17](doc)\n[#18](doc)";
	assert.equal(show([assistant(text(md))])[0].content[0].text, md + "\n\n[#44]");
});
test("non-linear branch corrects only the projected tail, original expand retains the report", (t) => {
	const f = fixture();
	t.after(() => f.rt.shutdown());
	f.add("user", "start");
	f.add("assistant", "other");
	f.add("assistant", "answer\n\n[#2]");
	f.entries[2].parentId = "e1";
	const branch = [f.entries[0], f.entries[2]];
	f.host.contextEntries = () => branch;
	const p = f.rt.onContext(
		branch.map((e) => e.message),
		f.host,
	);
	assert.equal(p[1].content[0].text, "answer\n\n[#3]");
	const page = f.rt.reader(f.host).expand({ tag: 3, tokenLimit: 512 });
	assert.match(page.text, /answer/);
	assert.match(page.text, /\[#2\]/);
});
test("old admitted prefix persists across append and restart; first confirmed model switch retires it", (t) => {
	const f = fixture();
	t.after(() => f.rt.shutdown());
	f.add("assistant", "old");
	f.add("assistant", "", { content: [call("a")], stopReason: "toolUse" });
	f.add("toolResult", "done", { toolCallId: "a", toolName: "read", isError: false });
	const j = new SessionJournal({ agentDir: f.agentDir, ...f.host.session() }, "1");
	const route = routeKey(f.host.feedbackModel);
	j.append([
		{ type: "admission", id: "old", atHostEntryId: "e3", timestamp: "t", request: "r", route, outcome: "sent" },
	]);
	j.close();
	f.add("assistant", "new");
	f.add("user", "continue");
	const p = f.project();
	assert.deepEqual(
		p.map((m) => m.content[0].text),
		["[#1] old", "[#2] ", "[#3] done", "new\n\n[#4]", "[#5] continue"],
	);
	f.rt.requestPrepared(f.host, undefined, { route });
	f.rt.requestFinished(true);
	f.reset();
	assert.deepEqual(f.project(), p);
	f.host.feedbackModel.model = "other";
	const q = f.project();
	assert.equal(q[0].content[0].text, "old\n\n[#1]");
	assert.deepEqual(q[1], f.entries[1].message);
	assert.equal(q[2].content[0].text, "[#3] [call #2] done");
	f.rt.requestPrepared(f.host, undefined, { route: routeKey(f.host.feedbackModel) });
	f.rt.requestFinished(true);
	f.reset();
	assert.deepEqual(f.project(), q);
});

const bridge = { provider: "AnyRouter", model: "gemini-4-neon-cc-format", api: "anthropic-messages" };
const signed = (body, signature = "opaque") => ({
	...bridge, stopReason: "stop",
	content: [{ type: "thinking", thinking: "", thinkingSignature: signature }, text(body)],
});
function bridgeSession(t) {
	const f = fixture();
	t.after(() => f.rt.shutdown());
	f.host.feedbackModel = { ...bridge };
	f.add("user", "ping");
	f.add("assistant", "", signed("PONG\n\n[#3]"));
	f.add("user", "next");
	return f;
}
function tools(f, id) {
	f.add("assistant", "", { ...bridge, content: [call(id)], stopReason: "toolUse" });
	f.add("toolResult", "ok", { toolCallId: id, toolName: "read", isError: false });
}
function commit(f, sent = true) {
	f.rt.requestPrepared(f.host, undefined, { route: routeKey(f.host.feedbackModel) });
	f.rt.requestFinished(sent);
}

test("signed prose: first follow-up is byte-stable; delayed, scoped addresses survive retry and restart", t => {
	const f = bridgeSession(t);
	writeConfig(f.agentDir, { ...f.cfg, showTokenHints: false });
	const original = structuredClone(f.entries);
	const plain = f.project();
	assert.deepEqual(plain[1], original[1].message);
	assert.deepEqual(plain[2].content, [text("[#3] next")]);
	assert.equal(plain.length, 3);
	commit(f);
	f.reset();
	f.add("assistant", "", signed("no address"));
	f.add("user", "again");
	f.add("assistant", "", signed("correct\n\n[#6]"));
	f.add("user", "use tools");
	f.add("assistant", "", { ...bridge, content: [call("a"), call("b")], stopReason: "toolUse" });
	for (const id of ["b", "a"]) f.add("toolResult", "ok", { toolCallId: id, toolName: "read", isError: false });
	const result = f.project();
	assert.deepEqual(result.slice(0, 3), plain);
	for (const i of [3, 5, 7]) assert.deepEqual(result[i], f.entries[i].message);
	assert.equal(result[8].content[0].text, "[#9] [call #8/2] [Dynamite: assistant before user #3 is #2; its trailing #3 is stale.] [Dynamite: assistant before user #5 is #4.] ok");
	assert.equal(result[9].content[0].text, "[#10] [call #8/1] ok");
	assert.deepEqual(f.project(), result);
	commit(f, false);
	f.reset();
	assert.deepEqual(f.project(), result);
	commit(f);
	tools(f, "more");
	assert.deepEqual(f.project().slice(0, 10), result);
	assert.equal(f.project().at(-1).content[0].text, "[#12] [call #11] ok");
	assert.deepEqual(f.entries.slice(0, 3), original);
	const expand = tag => f.rt.reader(f.host).expand({ tag, tokenLimit: 512 }).text;
	assert.match(expand(2), /PONG[\s\S]*\[#3\]/);
	assert.match(expand(3), /next/);
	assert.equal(f.rt.reduce([{ kind: "message", ordinal: 2 }], "model", f.host).accepted.length, 1);
	assert(f.rt.flush(f.host).ok);
	const reduced = f.project();
	assert.deepEqual(reduced[1].content, [text("[#2 omitted]")]);
	assert.deepEqual(reduced[2], plain[2]);
	assert.doesNotMatch(JSON.stringify(reduced), /PONG|trailing #3/);
	assert.match(reduced[8].content[0].text, /assistant before user #5 is #4/);
	commit(f);
	f.reset();
	assert.deepEqual(f.project(), reduced);
});

test("signed prose: branch-local carrier, archived source and retired receipt", t => {
	const f = bridgeSession(t);
	tools(f, "left");
	const left = f.project();
	assert.match(left.at(-1).content[0].text, /trailing #3 is stale/);
	commit(f);
	f.reset();
	tools(f, "right");
	f.entries[5].parentId = "e3";
	const path = [0, 1, 2, 5, 6].map(i => f.entries[i]);
	f.host.contextEntries = () => path;
	const show = () => f.rt.onContext(path.map(e => e.message), f.host);
	assert.match(show().at(-1).content[0].text, /^\[#7\] \[call #6\] \[Dynamite: assistant before user #3 is #2;/);
	commit(f);
	f.reset();
	f.host.contextEntries = () => f.entries;
	f.entries[5].parentId = "e5";
	tools(f, "later");
	assert.equal(f.rt.compression({ id: "done", tags: "#1-2", replacementText: "archived" }, f.host).state, "queued");
	assert(f.rt.flush(f.host).ok);
	const summary = JSON.stringify(f.project());
	assert.match(summary, /archived/);
	assert.doesNotMatch(summary, /PONG|trailing #3/);
});

test("signed prose: only new proven receipts qualify; dropping the carrier does not reannounce", t => {
	const f = bridgeSession(t);
	f.add("assistant", "", { ...bridge, content: [call("big", "x ".repeat(7000))], stopReason: "toolUse" });
	f.add("toolResult", "ok", { toolCallId: "big", toolName: "read", isError: false });
	const before = f.project();
	assert.match(before.at(-1).content[0].text, /^\[#5\] \[args #4\/1 .*?\] .*?\[Dynamite: assistant before user #3 is #2;/);
	commit(f);
	tools(f, "big"); // the original call ID has become ambiguous
	tools(f, "new");
	const appended = f.project();
	assert.deepEqual(appended.slice(0, 5), before);
	assert.equal(JSON.stringify(appended).match(/trailing #3/g)?.length, 1);
	assert.equal(f.rt.reduce([{ kind: "message", ordinal: 5 }], "model", f.host).accepted.length, 1);
	assert(f.rt.flush(f.host).ok);
	assert.doesNotMatch(JSON.stringify(f.project()), /trailing #3/);
	commit(f);
	f.reset();
	tools(f, "fresh");
	assert.doesNotMatch(JSON.stringify(f.project()), /trailing #3/);
});

test("signed prose: preserve admitted old receipts; wait for a new complete group and keep links on return", t => {
	const f = bridgeSession(t);
	tools(f, "old");
	f.host.feedbackModel = { ...bridge, provider: "other" };
	const old = f.project().at(-1);
	commit(f);
	f.reset();
	f.host.feedbackModel = { ...bridge };
	assert.deepEqual(f.project().at(-1), old);
	commit(f);
	f.add("assistant", "", { ...bridge, content: [call("bad")], stopReason: "toolUse" });
	f.add("toolResult", "orphan", { toolName: "edit", toolCallId: "bad", isError: false });
	assert.doesNotMatch(JSON.stringify(f.project()), /Dynamite:/);
	commit(f);
	tools(f, "valid");
	const out = f.project();
	assert.match(out.at(-1).content[0].text, /^\[#9\] \[call #8\] \[Dynamite: assistant before user #3 is #2;/);
	commit(f);
	f.host.feedbackModel = { ...bridge, provider: "other" };
	assert.doesNotMatch(JSON.stringify(f.project()), /Dynamite:/);
	commit(f);
	f.host.feedbackModel = { ...bridge };
	assert.deepEqual(f.project(), out);
});

test("signed prose: protect native Anthropic Messages by protocol, regardless of provider or model name", t => {
	for (const change of [{ provider: "other" }, { model: "other-model" }]) {
		const f = bridgeSession(t);
		Object.assign(f.host.feedbackModel, change);
		// Pi drops foreign thinking even when both endpoints speak Anthropic Messages.
		assert.equal(f.project()[1].content.at(-1).text, "PONG\n\n[#2]");
		Object.assign(f.entries[1].message, change);
		assert.equal(f.project()[1].content.at(-1).text, "PONG\n\n[#3]");
	}
});

test("signed prose: a legacy Anthropic prefix cannot alter signed text on upgrade or reopen", t => {
	const f = bridgeSession(t);
	f.host.feedbackModel.provider = "private";
	f.entries[1].message.provider = "private";
	const j = new SessionJournal({ agentDir: f.agentDir, ...f.host.session() }, "1");
	// Admissions predating self-tags have no legacyTagsThrough field.
	j.append([{ type: "admission", id: "old", atHostEntryId: "e3", timestamp: "t",
		request: "old", route: routeKey(f.host.feedbackModel), outcome: "sent" }]);
	j.close();
	const original = structuredClone(f.entries[1].message);
	assert.deepEqual(f.project()[1], original);
	commit(f);
	f.reset();
	assert.deepEqual(f.project()[1], original);
});

test("signed prose: native OpenAI and Google replies keep ordinary final-answer tags", t => {
	for (const api of ["openai-completions", "openai-responses", "openai-codex-responses", "google-generative-ai"]) {
		const f = bridgeSession(t);
		f.host.feedbackModel.api = api;
		const reply = f.entries[1].message;
		reply.api = api;
		if (api.endsWith("responses")) reply.content[1] = text("PONG\n\n[#3]", "final_answer");
		tools(f, "next");
		const out = f.project();
		assert.equal(out[1].content.at(-1).text, "PONG\n\n[#2]", api);
		assert.doesNotMatch(JSON.stringify(out), /Dynamite:/, api);
	}
});

test("signed prose: unsigned replies and payloads keep ordinary tagging rules", t => {
	const f = bridgeSession(t);
	f.entries[1].message.content[0].thinkingSignature = " ";
	f.add("assistant", "", signed('{"n":1}'));
	f.add("assistant", "", signed("right\n\n[#5]"));
	tools(f, "check");
	const out = f.project();
	assert.equal(out[1].content.at(-1).text, "PONG\n\n[#2]");
	assert.doesNotMatch(JSON.stringify(out), /Dynamite:/);
});
