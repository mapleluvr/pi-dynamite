import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fixture } from "./fixture-session.mjs";
import { workbenchPanel } from "../src/workbench.ts";
import { inspectJournal, journalPath } from "../src/journal.ts";

function scenario(t) {
	const f = fixture();
	t.after(() => { f.rt.shutdown(); rmSync(f.agentDir, { recursive: true, force: true }); });
	f.add("user", "write");
	f.add("assistant", "", { stopReason: "toolUse", content: [
		{ type: "text", text: "private commentary" },
		{ type: "toolCall", id: "secret-id", name: "write", arguments: { path: "alpha", body: "payload ".repeat(6000) } },
		{ type: "toolCall", id: "other", name: "edit", arguments: { path: "beta", body: "edited ".repeat(80) } },
	] });
	f.add("toolResult", "out-b", { toolCallId: "other", toolName: "edit", isError: false });
	f.add("toolResult", "out-a", { toolCallId: "secret-id", toolName: "write", isError: false });
	f.add("user", "next");
	f.add("assistant", "ok", { stopReason: "stop" });
	return {
		f, status: () => f.rt.status(f.host),
		reduce: (...tags) => f.rt.reduce(tags.map(ordinal => ({ kind: "message", ordinal })), "model", f.host),
		edit: () => f.rt.pairChange({ id: "mask", edits: [{ resultTag: 4, mode: "replace",
			changes: [{ key: "/call/path", keep: true }, { key: "/result", keep: true }] }] }, f.host),
	};
}

for (const order of ["applied", "pending", "pair first"]) {
	test("result overlay and parallel Pair edits · " + order, t => {
		const { f, status, reduce, edit } = scenario(t);
		if (order === "pair first") {
			assert.equal(edit().edits[0].state, "queued");
			assert(f.rt.flush(f.host).ok);
		}
		assert.equal(reduce(3,4).accepted.length, 2);
		if (order === "applied") assert(f.rt.flush(f.host).ok);
		if (order !== "pair first") assert.equal(edit().edits[0].state, "queued");
		const pending = status();
		assert(f.rt.flush(f.host, pending.changes.key).ok);
		f.reset();
		assert.equal(status().occupancy.tokens, pending.changes.preview);
		const wire = f.project();
		assert.equal(edit().edits[0].state, "applied");
		assert.doesNotMatch(JSON.stringify(wire), /payload|out-a|out-b/);
		const history = JSON.parse(wire[1].content[0].text.split("\n")[1]);
		assert.deepEqual(history.pairs.map(p => [p.result, p.call.path]), [
			["<dynamite-holder>", "beta"], ["<dynamite-holder>", "alpha"],
		]);
		assert.equal(history.pairs[1].call.body, "<dynamite-holder>");
		assert.equal(f.rt.reader(f.host).expand({ tag: 4, key: "/result" }).text, "out-a");
		assert.equal(f.rt.reader(f.host).expand({ tag: 4, key: "/call/body" }).text.slice(0, 7), "payload");
	});
}

for (const immediate of [true, false]) test("a complete direct range may follow result marks · " + immediate, t => {
	const { f, reduce, status } = scenario(t);
	reduce(3, 4);
	if (immediate) assert(f.rt.flush(f.host).ok);
	const input = { id: "done", tags: "#2-4", replacementText: "saved alpha and beta" };
	assert.throws(() => f.rt.compression({ ...input, tags: "#2-3" }, f.host));
	assert.equal(f.rt.compression(input, f.host).state, "queued");
	assert(f.rt.flush(f.host, status().changes.key).ok);
	f.reset();
	assert.equal(status().queue.count, 0);
	const body = JSON.stringify(f.project());
	assert.match(body, /saved alpha and beta/);
	assert.doesNotMatch(body, /payload|out-a|out-b/);
});

test("Workbench targets only the remaining material and invalidates stale decisions", t => {
	const { f, status, reduce } = scenario(t);
	const old = status().materials[0];
	reduce(3,4);
	assert(f.rt.flush(f.host).ok);
	const path = journalPath(f.agentDir, "id");
	const before = inspectJournal(path);
	const current = status(), item = current.materials[0];
	assert.equal(item.tag, 2);
	assert.equal(item.omitted, 2);
	assert.equal(item.commentary, true);
	assert.deepEqual(item.remaining, [2]);
	assert(item.arguments >= 8192);
	assert.doesNotMatch(JSON.stringify(current), /alpha|private commentary|out-a|secret-id|payload/);
	const panel = workbenchPanel(f.rt.config(f.host), current);
	assert(panel.categories.find(p => p.id === "context").rows.some(row => row.id === "material-2"));
	assert.throws(() => f.rt.queueMaterial(f.host, old.key, "group"), /changed/);
	assert.deepEqual(inspectJournal(path), before);
	assert.equal(f.rt.queueMaterial(f.host, item.key, "group").accepted.length, 1);
	assert.throws(() => f.rt.queueMaterial(f.host, item.key, "group"), /changed/);
	assert(f.rt.flush(f.host).ok);
	assert.match(JSON.stringify(f.project()), /completed tools #2/);
	assert.deepEqual(status().materials, []);
});

test("only queue remaining results in a mixed group; an endpoint switch invalidates approval", t => {
	const { f, status, reduce } = scenario(t);
	reduce(4);
	const item = status().materials[0];
	assert.equal(item.queued, 1);
	assert.deepEqual(item.remaining, [2, 3]);
	const before = { ...f.host, endpoint: "http://localhost:1" };
	assert.throws(() => f.rt.queueMaterial(before, item.key, "results"), /changed/);
	assert.throws(() => f.rt.queueMaterial(f.host, item.key, "reasoning"), /changed/);
	assert.deepEqual(f.rt.queueMaterial(f.host, item.key, "results").accepted.map(x => x.label), ["#3"]);
	assert.deepEqual(status().materials[0].remaining, [2]);
	assert.equal(status().queue.count, 2);
	assert.equal(f.rt.flush(f.host).ok, true);
	assert.match(JSON.stringify(f.project()), /payload/);
});

test("result omission takes precedence over previous edits on repeated Pair changes", t => {
	const { f, status, reduce } = scenario(t);
	const edit = (id, key, value) => f.rt.pairChange({ id, edits: [{
		resultTag: 4, mode: "patch", changes: [{ key, value }],
	}] }, f.host).edits[0];
	assert.equal(edit("v1", "/result", "changed-result").state, "queued");
	reduce(4);
	assert(f.rt.flush(f.host).ok);
	assert.equal(edit("bad", "/result", "resurrected").state, "rejected");
	assert.equal(edit("v2", "/call/body", "body-v2").state, "queued");
	assert(f.rt.flush(f.host).ok);
	f.reset();
	const text = JSON.stringify(f.project());
	assert.match(text, /body-v2/);
	assert.match(text, /out-b/);
	assert.doesNotMatch(text, /changed-result|resurrected|out-a|payload/);
	assert.deepEqual(status().materials, []);
	assert.equal(reduce(2).rejected.length, 1);
});

test("explicit source inspection is scoped, cold and control-safe, including omitted results", t => {
	const { f, status, reduce } = scenario(t);
	f.entries[1].message.content.unshift({ type: "thinking", thinking: "private-thought", thinkingSignature: "secret" });
	f.entries[2].message.content[0].text = "visible\x1b]52;bad\x07\u202e";
	f.entries[2].message.details = "private-details";
	const path = journalPath(f.agentDir, "id");
	const item = status().materials[0];
	assert.equal(item.commentary, true);
	assert.match(f.rt.materialSource(f.host, item.key, 2), /private commentary.*write.*payload/s);
	assert.throws(() => f.rt.materialSource(f.host, item.key, 5), /changed/);
	assert.equal(existsSync(path), false);
	reduce(3);
	assert(f.rt.flush(f.host).ok);
	f.reset();
	const next = status().materials[0];
	assert.throws(() => f.rt.materialSource(f.host, item.key, 2), /changed/);
	const db = new DatabaseSync(path);
	try {
		db.exec("BEGIN IMMEDIATE");
		const original = f.rt.materialSource(f.host, next.key, 3);
		assert.match(original, /visible/);
		assert.doesNotMatch(original, /[\x1b\x07\u202e]|private-details/);
		assert.doesNotMatch(f.rt.materialSource(f.host, next.key, 2), /private-thought|secret-id|secret/);
	} finally { db.close(); }
});

test("inspection identifies original session text separately from a Pi context edit", t => {
	const { f, status } = scenario(t);
	f.host.toContextMessages = e => e.id === "e3" ? [
		{ ...e.message, content: [{ type: "text", text: "pi-replacement" }] },
	] : [e.message];
	const step = status().materials[0];
	assert.equal(f.rt.materialSource(f.host, step.key, 3), "toolResult\nout-b");
	f.entries[2].message.content[0].text = "out-c";
	assert.throws(() => f.rt.materialSource(f.host, step.key, 3), /changed/);
});

test("source changes of identical size cannot inherit a material approval", t => {
	const { f, status } = scenario(t);
	const item = status().materials[0];
	f.entries[1].message.content[1].arguments.path = "delta";
	assert.throws(() => f.rt.queueMaterial(f.host, item.key, "group"), /changed/);
	assert.equal(status().queue.count, 0);
});
