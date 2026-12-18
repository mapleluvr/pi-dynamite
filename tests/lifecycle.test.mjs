import assert from "node:assert/strict";
import { test } from "node:test";
import { rmSync } from "node:fs";
import { fixture } from "./fixture-session.mjs";

function history(t) {
	const f = fixture();
	t.after(() => { f.rt.shutdown(); rmSync(f.agentDir, { recursive: true, force: true }); });
	f.add("user", "stay local");
	f.add("assistant", "", { stopReason: "toolUse", content: [
		{ type: "toolCall", name: "read", id: "run", arguments: { path: "source.ts" } },
	] });
	f.add("toolResult", "exact evidence", { toolCallId: "run", toolName: "read", isError: false });
	f.add("assistant", "removed by host");
	f.add("user", "new deadline");
	f.add("assistant", "draft conclusion");
	const gap = f.entries[3];
	const visible = () => f.entries.filter(e => e !== gap);
	f.host.contextEntries = visible;
	const wire = () => JSON.stringify(f.rt.onContext(f.host.contextEntries().map(e => e.message), f.host));
	const age = () => { for (let n = 0; n < 4; n++) f.add("assistant", "advance " + n); };
	const phase = (id, tags) => f.rt.compression(tags ? { id, tags, replacementText: "summary " + id } : { id }, f.host);
	const mark = (...ordinals) => f.rt.reduce(ordinals.map(ordinal => ({ kind:"message", ordinal })), "model", f.host);
	const flush = () => f.rt.flush(f.host);
	return { f, wire, phase, mark, age, flush };
}

test("fold → queue a gapped phase across a correction → mature atomically → reopen, reread and merge", t => {
	const { f, wire, phase, mark, age, flush } = history(t);
	assert.equal(mark(2, 3).accepted.length, 2);
	assert(flush().ok);
	const before = wire();
	assert.match(before, /completed tools/);
	const first = phase("a", "#1-6");
	assert.equal(first.state, "queued");
	assert.equal(first.coverage.skipped, 1);
	assert.equal(first.coverage.preservedUsers, 2);
	assert(first.coverage.protected > 0);
	assert.equal(first.coverage.readyThrough, 3);
	assert.equal(flush().ok, false);
	f.reset();
	assert.equal(wire(), before);
	age();
	assert.equal(phase("a").coverage.protected, 0);
	const status = f.rt.status(f.host);
	assert(f.rt.flush(f.host, status.changes.key).ok);
	f.reset();
	assert.equal(f.rt.status(f.host).occupancy.tokens, status.changes.preview);
	assert.equal(phase("a").state, "applied");
	assert.match(wire(), /stay local.*new deadline/);
	assert.doesNotMatch(wire(), /draft conclusion|exact evidence|completed tools/);
	assert.equal(wire().split("summary a").length, 2);
	const raw = f.rt.reader(f.host).expand({ tag:3 });
	assert.match(raw.text, /exact evidence/);
	assert.equal(f.rt.reader(f.host).expand({ tag:3, key:"/call/path" }).text, "source.ts");
	assert.throws(() => phase("short", "#2-3"), /Compaction:1/);
	assert.equal(phase("combined", "#1-8").state, "queued");
	assert.match(wire(), /summary a/);
	assert(flush().ok);
	f.reset();
	assert.equal(phase("a").state, "superseded");
	assert.equal(phase("combined").state, "applied");
	assert.match(wire(), /summary combined/);
	assert.doesNotMatch(wire(), /summary a|advance 1/);
	assert.match(wire(), /stay local.*new deadline/);
	assert.equal(f.rt.reader(f.host).expand({ id:raw.id, version:raw.version }).text, raw.text);
	assert(f.rt.reader(f.host).search({query:"summary a",mode:"exact"}).hits.some(h => !h.resident));
});

test("a visible hole, absent endpoint or changed span cannot silently widen a stage", t => {
	const { f, wire, phase, age, flush } = history(t);
	assert.throws(() => phase("invalid", "#1-99"), /source/i);
	assert.throws(() => phase("split", "#1-2"), /incomplete-tool-pair.*#2-3/);
	assert.throws(() => phase("end", "#1-4"), /visible endpoints/);
	assert.throws(() => phase("disconnected", "#1,#5-6"), /contiguous/);
	phase("old", "#1-6");
	age();
	f.host.contextEntries = () => f.entries;
	assert.equal(phase("old").state, "conflict");
	assert.equal(flush().ok, false);
	assert.match(wire(), /removed by host/);
	assert.equal(phase("fresh", "#1-6").state, "queued");
	assert(flush().ok);
	assert.match(wire(), /summary fresh/);
});

test("two phases separated by a user correction consolidate without taking ownership of it", t => {
	const { phase, age, flush, wire } = history(t);
	age();
	phase("one", "#2-3");
	phase("two", "#6");
	assert(flush().ok);
	assert.equal(phase("both", "Compaction:1,Compaction:2").coverage.preservedUsers, 1);
	assert(flush().ok);
	assert.match(wire(), /stay local.*new deadline.*summary both/);
	assert.doesNotMatch(wire(), /summary one|summary two/);
});

test("a direct read skips unrelated document rendering and rejects sources on a different branch", t => {
	const { f } = history(t);
	const read = f.rt.reader(f.host);
	const original = read.expand({ tag: 3 });
	f.host.leafId = () => f.entries[0].id;
	f.host.contextEntries = () => [f.entries[0]];
	const branch = f.rt.reader(f.host);
	assert.throws(() => branch.expand({ tag: 3 }), /tag/i);
	assert.throws(() => branch.expand({ id: original.id, version: original.version }), /version/i);
	assert.match(branch.expand({ tag: 1 }).text, /stay local/);
});

test("a phase inherits a live Pair without unmasking it while waiting", t => {
	const { f, wire, phase, age, flush } = history(t);
	const patch = { id:"mask", edits:[{ resultTag:3, mode:"patch", changes:[{key:"/call/path",value:"trimmed"}] }] };
	f.rt.pairChange(patch, f.host);
	assert.throws(() => phase("a", "#1-6"), /pending Pair/);
	assert(flush().ok);
	assert.match(wire(), /trimmed/);
	phase("a", "#1-6");
	assert.match(wire(), /trimmed/);
	assert.doesNotMatch(wire(), /source.ts/);
	age();
	assert(flush().ok);
	f.reset();
	assert.equal(f.rt.pairChange({id:"mask"}, f.host).edits[0].state, "superseded");
	assert.match(wire(), /summary a/);
	assert.doesNotMatch(wire(), /source.ts|trimmed/);
});

test("a long range gives a bounded receipt and does not conceal user-only material", t => {
	const { f, phase, age, flush, wire } = history(t);
	for(let n=0; n<75; n++) age();
	assert.throws(() => phase("empty","#1"), /user/i);
	assert(JSON.stringify(phase("long","#1-300")).length < 500);
	assert(flush().ok);
	assert.match(wire(), /stay local.*new deadline/);
	const read = f.rt.reader(f.host);
	const found = read.search({ query:"summary long",mode:"exact",tokenLimit:1024 });
	const hit = found.hits.find(h => h.id === "block:1");
	assert.equal(hit.sourceCount, 297);
	assert(found.tokenCount <= 1024);
	assert.equal(read.expand({id:hit.id,version:hit.version}).text, "summary long");
});
