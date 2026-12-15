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
