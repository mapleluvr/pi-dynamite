import assert from "node:assert/strict";
import { test } from "node:test";
import { rmSync } from "node:fs";
import { fixture } from "./fixture-session.mjs";
import { writeConfig } from "../src/config.ts";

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

test("Compaction: unresolved tool work, pending marks and unselected summaries cannot become housekeeping", t => {
	for (const kind of ["pending", "failed", "unselected", "nested-error", "media", "failed-reduced"]) {
		const f = fixture();
		t.after(() => { f.rt.shutdown(); rmSync(f.agentDir, { recursive: true, force: true }); });
		const phase = (id, tags) => f.rt.compression({ id, tags, replacementText: id }, f.host);
		f.add("assistant", "left");
		const custom = kind === "unselected";
		if (custom) f.add("custom", "From Lead", { customType:"intercom_message" });
		else {
			const name = kind === "pending" || kind === "failed-reduced" ? "read" : kind === "nested-error" ? "codemode" : "ctx_write";
			f.add("assistant", "", { stopReason:"toolUse", content:[{ type:"toolCall", name, id:"c", arguments:{} }] });
			f.add("toolResult", "result", { toolName:name, toolCallId:"c", isError:kind === "failed" || kind === "failed-reduced",
				...(kind === "media" ? { content:[{type:"image",data:"test",mimeType:"image/png"}] } : {}),
				...(kind === "nested-error" ? { details:{calls:[{name:"ctx_write",status:"error"}]} } : {}) });
		}
		f.add("assistant", "right");
		for (let n = 0; n < 5; n++) f.add("assistant", "tail");
		phase("one", "#1");
		if (custom) phase("two", "#2");
		phase("last", custom ? "#3" : "#4");
		assert(f.rt.flush(f.host).ok);
		if (kind === "pending" || kind === "failed-reduced") {
			assert.equal(f.rt.reduce([2,3].map(ordinal => ({kind:"message",ordinal})), "model", f.host).accepted.length, 2);
			if (kind === "failed-reduced") assert(f.rt.flush(f.host).ok);
		}
		assert.throws(() => phase("merge", custom ? "Compaction:1,Compaction:3" : "Compaction:1-2"),
			custom ? /has Compaction:2/ : /has #2-3/, kind);
	}
});

test("Compaction uses the source API override to cross only truly invisible fragments", t => {
	for (const template of ["openai-responses", "openai-completions"]) {
		const f = fixture();
		t.after(() => { f.rt.shutdown(); rmSync(f.agentDir, { recursive: true, force: true }); });
		writeConfig(f.agentDir, { ...f.cfg, protocolTemplates: { "alias-responses": template } });
		f.add("assistant", "left");
		f.add("assistant", "", {
			provider: "p", model: "gpt-6.3", api: "alias-responses",
			stopReason: "length", rawStopReason: "incomplete.max_output_tokens", usage: { output: 0 },
			content: [{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify({
				type: "reasoning", id: "rs_1", summary: [], content: [], encrypted_content: "enc",
			}) }],
		});
		f.add("assistant", "right");
		for (let i = 0; i < 4; i++) f.add("assistant", "tail-" + i);
		const phase = (id, tags) => f.rt.compression({ id, tags, replacementText: id }, f.host);
		phase("left", "#1");
		phase("right", "#3");
		assert(f.rt.flush(f.host).ok);
		const merge = () => phase("both", "Compaction:1-2");
		if (template === "openai-responses") assert.equal(merge().blockId, 3);
		else assert.throws(merge, /has #2/);
	}
});

test("merging Compaction blocks preserves custom collaboration inputs, absorbs housekeeping/reduced/control gaps, and survives re-merge", t => {
	const f = fixture();
	t.after(() => { f.rt.shutdown(); rmSync(f.agentDir, { recursive: true, force: true }); });
	const phase = (id, tags) => f.rt.compression({ id, tags, replacementText: "summary " + id }, f.host);
	const mark = (...targets) => f.rt.reduce(targets, "model", f.host);
	const flush = () => f.rt.flush(f.host);
	const wire = () => JSON.stringify(f.project());
	const addTool = (id, name, args, out, extra = {}) => {
		const content = [];
		if (extra.text) content.push({ type: "text", text: extra.text });
		content.push({ type: "toolCall", name, id, arguments: args });
		f.add("assistant", "", { stopReason: "toolUse", content });
		f.add("toolResult", out, { toolCallId: id, toolName: name, isError: !!extra.isError, ...(extra.details ? { details: extra.details } : {}) });
	};

	// #1 user, #2-3 phase 1 work
	f.add("user", "initial goal");
	addTool("c1", "read", { path: "a.ts" }, "body-a");
	// #4-5 pure ctx_compress bookkeeping
	addTool("c2", "ctx_compress", { id: "p1", tags: "#2-3", replacementText: "p1" }, "{\"blockId\":1}");
	// #6 active custom intercom message (must stay in place across Compaction merges)
	f.add("custom", "From Lead: keep invariant X", { customType: "intercom_message", display: true });
	// #7-8 pure ctx_expand status check + #9-10 pure housekeeping codemode
	addTool("c3", "ctx_expand", { view: "status" }, "{\"before\":1000}");
	addTool("c4", "codemode", { code: "ctx_write" }, "ok", { details: { calls: [{ name: "ctx_write", status: "ok" }] } });
	// #11-12 reduced work call + #13 reduced custom message (both marked spent)
	addTool("c5", "intercom", { action: "send" }, "sent");
	f.add("custom", "From Lead: stale ping", { customType: "intercom_message", display: true });
	// #14 retry control (even if not stripped by host adapter) + #15 truncated reasoning fragment
	f.add("custom", "Retrying.", { content: "Retrying.", customType: "__retry_trigger", display: false });
	f.add("assistant", "", {
		provider: "p", model: "gpt-6.3", api: "openai-responses",
		stopReason: "length", rawStopReason: "incomplete.max_output_tokens",
		usage: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
		content: [{
			type: "thinking", thinking: "",
			thinkingSignature: JSON.stringify({ type: "reasoning", id: "rs_1", summary: [], content: [], encrypted_content: "enc" }),
		}],
	});
	// #16-17 phase 2 work
	addTool("c6", "read", { path: "b.ts" }, "body-b");
	// #18 custom message, #19-20 phase 3 work
	f.add("custom", "From Lead: note for phase 3", { customType: "intercom_message", display: true });
	addTool("c7", "read", { path: "c.ts" }, "body-c");
	// tail to age phases out of protected tail
	for (let i = 0; i < 4; i++) f.add("assistant", "tail-" + i);

	assert.equal(phase("p1", "#2-3").blockId, 1);
	assert.equal(phase("p2", "#16-17").blockId, 2);
	assert.equal(phase("p3", "#19-20").blockId, 3);
	assert.equal(mark(
		{ kind: "message", ordinal: 11 },
		{ kind: "message", ordinal: 12 },
		{ kind: "message", ordinal: 13 },
	).accepted.length, 3);
	assert(flush().ok);

	// Merge Compaction:1-2 using range syntax: preserves #6 intercom, absorbs housekeeping/reduced/control gaps
	const m12 = phase("m12", "Compaction:1-2");
	assert.equal(m12.coverage.preservedUsers, 0);
	assert.equal(m12.coverage.preservedCustom, 1);
	assert(flush().ok);
	f.reset();
	assert.match(wire(), /From Lead: keep invariant X/);
	assert.doesNotMatch(wire(), /From Lead: stale ping|body-a|body-b|summary p1|summary p2|completed tools/);
	assert.match(wire(), /summary m12/);

	// Re-merging Compaction:4,Compaction:3 keeps both #6 and #18 custom messages intact
	const m123 = phase("m123", "Compaction:4,Compaction:3");
	assert.equal(m123.coverage.preservedUsers, 0);
	assert.equal(m123.coverage.preservedCustom, 2);
	assert(flush().ok);
	assert.match(wire(), /From Lead: keep invariant X.*From Lead: note for phase 3.*summary m123/);

	// Explicit numeric range #1-20 compresses custom messages while still preserving real user #1
	const full = phase("full", "#1-20");
	assert.equal(full.coverage.preservedUsers, 1);
	assert(flush().ok);
	assert.match(wire(), /initial goal.*summary full/);
	assert.doesNotMatch(wire(), /From Lead: keep invariant X|From Lead: note for phase 3/);
});

test("merging across a reduced Compaction block succeeds without resurrecting originals, while active blocks or live work stay guarded", t => {
	const f = fixture();
	t.after(() => { f.rt.shutdown(); rmSync(f.agentDir, { recursive: true, force: true }); });
	const phase = (id, tags) => f.rt.compression({ id, tags, replacementText: "summary " + id }, f.host);
	const mark = (...targets) => f.rt.reduce(targets, "model", f.host);
	const flush = () => f.rt.flush(f.host);
	const wire = () => JSON.stringify(f.project());
	const addTool = (id, name, args, out, text = "") => {
		const content = [...(text ? [{ type: "text", text }] : []), { type: "toolCall", name, id, arguments: args }];
		f.add("assistant", "", { stopReason: "toolUse", content });
		f.add("toolResult", out, { toolCallId: id, toolName: name, isError: false });
	};

	f.add("user", "task");          // #1
	addTool("t1", "read", {}, "r1"); // #2-3 -> Compaction:1
	addTool("t2", "read", {}, "r2"); // #4-5 -> Compaction:2 (will be reduced)
	addTool("t3", "read", {}, "r3"); // #6-7 -> Compaction:3
	addTool("t4", "intercom", {}, "live reply"); // #8-9 unreduced business work
	addTool("t5", "ctx_expand", { tag: 2 }, "expanded evidence"); // #10-11 evidence read (must NOT auto-absorb)
	addTool("t6", "ctx_compress", { id: "x" }, "{}", "status report for user"); // #12-13 has prose (must NOT auto-absorb)
	addTool("t7", "read", {}, "r7"); // #14-15 -> Compaction:4
	for (let i = 0; i < 4; i++) f.add("assistant", "tail-" + i);

	phase("b1", "#2-3");
	phase("b2", "#4-5");
	phase("b3", "#6-7");
	phase("b4", "#14-15");
	assert(flush().ok);

	// Active Compaction:2 between 1 and 3 must not be silently swallowed; error names Compaction:2 and full span
	assert.throws(
		() => phase("skip-active", "Compaction:1,Compaction:3"),
		/contiguous.*Compaction:1 \(#3\)\.\.Compaction:3 \(#6\) has Compaction:2.*#2-7/,
	);

	// Once Compaction:2 is reduced and applied (invisible in projection), Compaction:1,Compaction:3 merges cleanly
	assert.equal(mark({ kind: "block", blockId: 2 }).accepted.length, 1);
	assert(flush().ok);
	assert.doesNotMatch(wire(), /summary b2|r2/);
	const merged13 = phase("m13", "Compaction:1,Compaction:3");
	assert.equal(merged13.blockId, 5);
	assert(flush().ok);
	assert.match(wire(), /summary m13/);
	assert.doesNotMatch(wire(), /summary b1|summary b2|summary b3|r1|r2|r3/);

	// Live business work (#8-9), evidence read (#10-11), and prose-bearing ctx_compress (#12-13) must block with actionable details
	assert.throws(
		() => phase("merge-live-gap", "Compaction:5,Compaction:4"),
		/contiguous.*1 gap\(s\) \(6 entries\): Compaction:5 \(#7\)\.\.Compaction:4 \(#14\) has #8-13 \(intercom, ctx_expand, ctx_compress\).*tags "#2-15"/,
	);

	// Partial reduction (only toolResult #9 reduced, assistant #8 unreduced) must still block
	assert.equal(mark({ kind: "message", ordinal: 9 }).accepted.length, 1);
	assert(flush().ok);
	assert.throws(
		() => phase("merge-partial-reduced", "Compaction:5,Compaction:4"),
		/contiguous.*#8-13/,
	);

	// Following the suggested "#2-15" succeeds
	assert.equal(phase("merge-full", "#2-15").state, "queued");
	assert(flush().ok);
	assert.match(wire(), /summary merge-full/);
});

test("merging across a host boundary or disconnected raw ranges returns targeted diagnostic guidance", t => {
	const f = fixture();
	t.after(() => { f.rt.shutdown(); rmSync(f.agentDir, { recursive: true, force: true }); });
	const phase = (id, tags) => f.rt.compression({ id, tags, replacementText: "summary " + id }, f.host);
	const flush = () => f.rt.flush(f.host);

	f.add("user", "start");               // #1
	f.add("assistant", "work one");       // #2
	// host summary boundary (unnumbered, boundary: true)
	f.entries.push({
		id: "b_host",
		type: "branch_summary",
		parentId: f.entries.at(-1).id,
		message: { role: "branchSummary", summary: "prior branch" },
	});
	f.add("assistant", "work two");       // #3
	f.add("assistant", "middle");         // #4
	f.add("assistant", "work three");     // #5
	for (let i = 0; i < 4; i++) f.add("assistant", "tail-" + i);

	phase("left", "#2");
	phase("right", "#3");
	assert(flush().ok);

	assert.throws(
		() => phase("cross-boundary", "Compaction:1,Compaction:2"),
		/contiguous.*host summary boundary between Compaction:1 \(#2\) and Compaction:2 \(#3\); split into separate merges/,
	);
	assert.throws(
		() => phase("raw-gap", "#3,#5"),
		/contiguous.*1 gap\(s\) \(1 entries\): #3\.\.#5 has #4 \(assistant\).*Use tags "#3-5"/,
	);
});
