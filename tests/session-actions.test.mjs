import { fixture } from "./fixture-session.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeConfig } from "../src/config.ts";

test("direct ranges → merge P1 → rewrite → restart → reduce; retain original versions", () => {
	const f = fixture();
	for (let i = 1; i <= 10; i++) f.add(i % 2 ? "user" : "assistant", "source-" + i);
	const edit = (id, tags, replacementText = id) => f.rt.compression({ id, tags, replacementText }, f.host);
	const flush = () => assert(f.rt.flush(f.host).ok);
	const wire = () => JSON.stringify(f.project());
	const orig = structuredClone(f.entries);
	assert.equal(edit("alpha", "#1-2").state, "queued");
	assert.equal(edit("beta", "#3-4").blockId, 2);
	assert.throws(() => edit("beta", "#3-4", "other"), /identity/i);
	flush();
	assert.match(wire(), /alpha.*beta/);
	const m = edit("merged", "Compaction:1,Compaction:2");
	flush();
	assert.equal(m.blockId, 3);
	assert.doesNotMatch(wire(), /alpha|beta|source-2"/);
	assert.match(wire(), /source-1.*source-3/);
	assert.match(wire(), /merged/);
	assert.equal(f.rt.compression({ id: "alpha" }, f.host).state, "superseded");
	assert.throws(() => edit("stale", "Compaction:1"), /superseded|unavailable/);
	assert.equal(edit("rewrite", "Compaction:3").blockId, 4);
	flush();
	f.reset();
	assert.match(wire(), /rewrite/);
	assert.equal(f.rt.compression({ id: "rewrite" }, f.host).state, "applied");
	assert.equal(f.rt.reduce([{ kind: "block", blockId: 2 }], "model", f.host).accepted.length, 0);
	assert.equal(f.rt.reduce([{ kind: "block", blockId: 4 }], "model", f.host).accepted.length, 1);
	flush();
	assert.doesNotMatch(wire(), /rewrite|source-2"/);
	assert.match(wire(), /source-1.*source-3/);
	assert.deepEqual(f.entries, orig);
	assert(
		f.rt
			.reader(f.host)
			.search({ query: "alpha", mode: "exact" })
			.hits.some((h) => h.id === "block:1" && !h.resident),
	);
	f.rt.shutdown();
});
test("reject incomplete native interaction, overlaps and stale source", () => {
	const f = fixture();
	f.add("user", "question");
	f.add("assistant", "call", { content: [{ type: "toolCall", name: "read", id: "x", arguments: {} }] });
	f.add("toolResult", "body", { toolCallId: "x", toolName: "read" });
	for (let i = 0; i < 4; i++) f.add("assistant", "filler");
	const edit = (id, tags) => f.rt.compression({ id, tags, replacementText: "summary" }, f.host);
	assert.throws(() => edit("bad", "#3"), /pair/);
	assert.throws(() => edit("split", "#1,#4"), /contiguous/);
	edit("first", "#2-3");
	assert.throws(() => edit("overlap", "#1-3"), /overlap/);
	f.entries[2].message.content[0].text = "new text";
	assert.equal(f.rt.flush(f.host).ok, false);
	assert.match(JSON.stringify(f.project()), /new text/);
	f.rt.shutdown();
});
test("stable first-delivery decisions survive restart and preference changes", () => {
	const f = fixture();
	f.add("user", "hello");
	f.add("assistant", "call", { content: [{ type: "toolCall", name: "read", id: "x", arguments: {} }] });
	f.add("toolResult", "hi ".repeat(9000), { toolName: "read", toolCallId: "x" });
	const first = f.project();
	assert.match(JSON.stringify(first), /text ~\d+ tok/);
	f.rt.requestPrepared(f.host);
	f.rt.requestFinished(true);
	f.reset();
	writeConfig(f.agentDir, { ...f.cfg, showTokenHints: false, reviewTools: false });
	f.add("user", "more");
	assert.deepEqual(f.project().slice(0, -1), first);
	f.rt.shutdown();
});
