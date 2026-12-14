import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { SessionJournal } from "../src/journal.ts";
import { makeHeader, storePathFor, foldRecords } from "../src/store.ts";

function fixture() {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-dy-journal-"));
	const identity = { agentDir, sessionId: "session", cwd: agentDir, sessionFile: join(agentDir, "s.jsonl") };
	const old = storePathFor(identity);
	mkdirSync(dirname(old), { recursive: true });
	const header = makeHeader(identity, "0.1", "test");
	const targets = [{ kind: "message", entryId: "a" }];
	const queue = { type: "reduce", id: "q", timestamp: "t", atHostEntryId: "a", op: "queue", targets };
	const apply = { ...queue, id: "apply", op: "apply", atHostEntryId: "b" };
	const cursor = {
		type: "cursor",
		id: "cursor",
		timestamp: "t",
		atHostEntryId: "b",
		compressedThroughStep: 0,
		protectedTail: { steps: 2, tokens: 100 },
	};
	const put = (rows) => writeFileSync(old, rows.map((r) => JSON.stringify(r) + "\n").join(""));
	return { identity, old, header, queue, apply, cursor, put };
}
test("legacy import is read only, durable under branch changes; writer excludes peers", () => {
	const { identity, old, header, queue, apply, cursor, put } = fixture();
	put([header, queue]);
	const bytes = readFileSync(old);
	const a = new SessionJournal(identity, "1");
	assert.throws(() => new SessionJournal(identity, "1"), /busy|locked/);
	assert.deepEqual(a.records, [header, queue]);
	const v = a.version;
	assert.equal(a.append([apply, cursor], v), v + 1);
	assert.equal(a.append([apply, cursor], v), v + 1);
	assert.throws(() => a.append([{ ...apply, timestamp: "changed" }, cursor], v), /identity|conflict/);
	assert.throws(() => a.append([{ ...queue, id: "stale" }], v), /stale/);
	a.close();
	const b = new SessionJournal(identity, "1");
	assert.deepEqual(foldRecords(b.records, new Set(["a"])).pending, queue.targets);
	assert.deepEqual(foldRecords(b.records, new Set(["a", "b"])).applied, queue.targets);
	assert.deepEqual(b.records.at(-1), cursor);
	b.close();
	assert.deepEqual(readFileSync(old), bytes);
	appendFileSync(old, "{");
	assert.throws(() => new SessionJournal(identity, "1"), /legacy/i);
});
test("legacy bad tail, bad record, partial transaction and foreign identity fail closed", () => {
	for (const variant of ["torn", "apply", "invalid", "identity"]) {
		const { identity, old, header, queue, apply, put } = fixture();
		put([
			{ ...header, ...(variant === "identity" ? { id: "other" } : {}) },
			queue,
			...(variant === "apply" ? [apply] : []),
		]);
		if (variant === "torn") appendFileSync(old, "{");
		if (variant === "invalid") appendFileSync(old, '{"type":"unknown"}\n');
		const bytes = readFileSync(old);
		assert.throws(() => new SessionJournal(identity, "1"), /legacy|identity|cursor/i);
		assert.deepEqual(readFileSync(old), bytes);
	}
});
test("an interrupted SQLite transaction releases ownership and publishes neither half", async () => {
	const { identity, queue, apply, cursor } = fixture();
	const seed = new SessionJournal(identity, "1");
	seed.append([queue]);
	seed.close();
	const code = `import {SessionJournal} from './src/journal.ts'
 const x=new SessionJournal(${JSON.stringify(identity)},'1')
 x.append(${JSON.stringify([apply, cursor])},x.version,()=>{process.stdout.write('hold');setInterval(()=>{},5000);Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0)})`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
		timeout: 15000,
		stdio: ["ignore", "pipe", "inherit"],
	});
	const end = once(child, "exit");
	try {
		const [b] = await once(child.stdout, "data");
		assert.equal(b.toString(), "hold");
		assert.throws(() => new SessionJournal(identity, "1"), /busy|locked/);
	} finally {
		child.kill("SIGKILL");
		await end;
	}
	const reopened = new SessionJournal(identity, "1");
	assert.deepEqual(reopened.records.slice(1), [queue]);
	reopened.append([apply, cursor]);
	reopened.close();
});
test("a missing identity witness cannot be silently regenerated", () => {
	const { identity } = fixture();
	const journal = new SessionJournal(identity, "1");
	journal.close();
	const path = journal.path + ".owner";
	renameSync(path, path + ".bak");
	assert.throws(() => new SessionJournal(identity, "1"), /identity|owner/i);
	assert(!existsSync(path));
});
test("no-session is ephemeral", () => {
	const { identity } = fixture();
	const j = new SessionJournal({ ...identity, sessionFile: undefined }, "1");
	assert.equal(j.path, ":memory:");
	j.close();
});
