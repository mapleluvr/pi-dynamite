import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
	appendRecords,
	encodeCwd,
	findStoreFiles,
	foldRecords,
	makeHeader,
	modelTimeline,
	newRecordId,
	readRecords,
	storePathFor,
	totalUsage,
} from "../src/store.ts";

const SESSION_ID = "01a0ae12-dc6d-7025-8205-1fca30eb40c1";

const identity = (agentDir) => ({
	agentDir,
	sessionId: SESSION_ID,
	// Pi names session files `${timestamp}_${sessionId}.jsonl` with the full id.
	sessionFile: `C:\\Users\\Administrator\\.pi\\agent\\sessions\\--D--Pi-extensions-pi-dynamite--\\2026-09-17T06-34-26-797Z_${SESSION_ID}.jsonl`,
	cwd: "D:\\Pi\\extensions\\pi-dynamite",
});

test("cwd encoding mirrors Pi session directory naming", () => {
	assert.equal(
		encodeCwd("D:\\Pi\\extensions\\pi-dynamite"),
		"--D--Pi-extensions-pi-dynamite--",
	);
	assert.equal(encodeCwd("/home/dev/project"), "--home-dev-project--");
});

test("store path sits next to the Pi session file, same name", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "dynamite-"));
	const path = storePathFor(identity(agentDir));
	assert.equal(
		path,
		join(
			agentDir,
			"dynamite",
			"sessions",
			"--D--Pi-extensions-pi-dynamite--",
			`2026-09-17T06-34-26-797Z_${SESSION_ID}.jsonl`,
		),
	);
});

test("appendRecords creates the file with a header and reads back", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "dynamite-"));
	const id = identity(agentDir);
	const path = storePathFor(id);
	const header = makeHeader(
		{
			agentDir,
			sessionId: id.sessionId,
			sessionFile: id.sessionFile,
			cwd: id.cwd,
		},
		"0.1.0",
		"2026-09-17T06:35:00.000Z",
	);
	assert.equal(existsSync(path), false);
	appendRecords(path, [], { header });
	assert.equal(existsSync(path), false, "empty writes must not create a file");

	appendRecords(
		path,
		[
			{
				type: "reduce",
				id: newRecordId(),
				timestamp: "2026-09-17T06:35:01.000Z",
				atHostEntryId: "e5",
				op: "queue",
				targets: [{ kind: "message", entryId: "e3" }],
				source: "user",
			},
		],
		{ header },
	);

	const records = readRecords(path);
	assert.equal(records.length, 2);
	assert.equal(records[0].type, "dynamite-header");
	assert.equal(records[0].id, id.sessionId);
	assert.equal(records[0].plugin.name, "pi-dynamite");
	assert.equal(records[1].op, "queue");
	assert.match(readFileSync(path, "utf8").split("\n")[0], /dynamite-header/);
});

test("a run record keeps its failure detail and context range on disk", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "dynamite-"));
	const id = identity(agentDir);
	const path = storePathFor(id);
	const header = makeHeader(
		{
			agentDir,
			sessionId: id.sessionId,
			sessionFile: id.sessionFile,
			cwd: id.cwd,
		},
		"0.1.0",
		"2026-09-17T06:35:00.000Z",
	);
	appendRecords(
		path,
		[
			{
				type: "run",
				id: "run-1",
				timestamp: "2026-09-17T06:35:01.000Z",
				atHostEntryId: "e5",
				stepRange: { from: 9, to: 16 },
				contextStepRange: { from: 5, to: 8 },
				model: { provider: "x", id: "y" },
				usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
				outcome: "failed",
				error: "Summarization failed: 400 MissingSessionID",
			},
		],
		{ header },
	);
	const run = readRecords(path).find((record) => record.type === "run");
	assert.deepEqual(run.contextStepRange, { from: 5, to: 8 });
	assert.equal(run.error, "Summarization failed: 400 MissingSessionID");
});

test("a pre-upgrade prepared request freezes only its own staged reductions on this branch", () => {
	const mark = (entryId) => ({ kind: "message", entryId });
	const prepared = { type: "admission", atHostEntryId: "e5", outcome: "prepared" };
	const applied = { type: "reduce", atHostEntryId: "e5", op: "apply", targets: [mark("e1")] };
	const rows = [
		prepared, applied,
		{ ...prepared, atHostEntryId: "other", legacyAppliedCount: 0 },
		{ ...applied, op: "queue", targets: [mark("e2")] },
		{ ...applied, targets: [mark("e2")] },
	];
	const s = foldRecords(rows, new Set(["e5"]));
	assert.equal(s.applied.length, 2);
	assert.equal(s.legacyAppliedCount, 1);
	assert.equal(foldRecords([{ ...prepared, legacyAppliedCount: 0 }, applied], null).legacyAppliedCount, 0);
});

test("fold applies queue, unqueue and apply operations in order", () => {
	const records = [
		{
			type: "reduce",
			id: "r1",
			timestamp: "t",
			atHostEntryId: "e5",
			op: "queue",
			targets: [
				{ kind: "message", entryId: "e3" },
				{ kind: "message", entryId: "e4" },
			],
			source: "model",
		},
		{
			type: "reduce",
			id: "r2",
			timestamp: "t",
			atHostEntryId: "e5",
			op: "unqueue",
			targets: [{ kind: "message", entryId: "e4" }],
			source: "user",
		},
		{
			type: "reduce",
			id: "r3",
			timestamp: "t",
			atHostEntryId: "e5",
			op: "apply",
			targets: [{ kind: "message", entryId: "e3" }],
			trigger: "flush",
		},
	];
	const state = foldRecords(records, new Set(["e5"]));
	assert.deepEqual(state.pending, []);
	assert.deepEqual(state.applied, [{ kind: "message", entryId: "e3" }]);
});

test("blocks are collected and committed blocks come from cursor records", () => {
	const block = {
		type: "block",
		id: "b1",
		timestamp: "t",
		atHostEntryId: "e9",
		blockId: 1,
		originalBlockIds: ["e2", "e3"],
		text: "compressed",
		runId: "run1",
		verified: true,
	};
	const cursor = {
		type: "cursor",
		id: "c1",
		timestamp: "t",
		atHostEntryId: "e9",
		compressedThroughStep: 2,
		protectedTail: { steps: 10, tokens: 20000 },
		lastTrigger: { cause: "flush", tokensBefore: 123, appliedBlockIds: [1] },
	};
	const state = foldRecords([block, cursor], new Set(["e9"]));
	assert.equal(state.blocks.size, 1);
	assert.equal(state.blocks.get(1).text, "compressed");
	assert.deepEqual([...state.committedBlockIds], [1]);
	assert.equal(state.cursor.compressedThroughStep, 2);
});

test("records anchored on an abandoned branch are ignored", () => {
	const onPath = {
		type: "reduce",
		id: "r1",
		timestamp: "t",
		atHostEntryId: "e5",
		op: "queue",
		targets: [{ kind: "message", entryId: "e3" }],
		source: "user",
	};
	const offPath = { ...onPath, id: "r2", atHostEntryId: "other-branch" };
	const nullAnchor = {
		...onPath,
		id: "r3",
		atHostEntryId: null,
		targets: [{ kind: "message", entryId: "e4" }],
	};
	const state = foldRecords([onPath, offPath, nullAnchor], new Set(["e5"]));
	assert.equal(state.offPath, 1);
	assert.deepEqual(state.pending, [
		{ kind: "message", entryId: "e3" },
		{ kind: "message", entryId: "e4" },
	]);
});

test("total usage sums every run, including failed ones", () => {
	const run = (input, output, outcome) => ({
		type: "run",
		id: `run-${input}`,
		timestamp: "t",
		atHostEntryId: "e5",
		stepRange: { from: 1, to: 2 },
		model: { provider: "anthropic", id: "claude-haiku-4-5" },
		usage: { input, output, cacheRead: 1, cacheWrite: 2 },
		outcome,
	});
	const totals = totalUsage([run(10, 5, "accepted"), run(3, 1, "failed")]);
	assert.deepEqual(totals, {
		input: 13,
		output: 6,
		cacheRead: 2,
		cacheWrite: 4,
	});
});

const runAt = (from, to, provider, id, outcome = "accepted") => ({
	type: "run",
	id: `run-${from}-${to}`,
	timestamp: "t",
	atHostEntryId: "e5",
	stepRange: { from, to },
	model: { provider, id },
	usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
	outcome,
});

test("modelTimeline groups consecutive runs by model and counts failures", () => {
	const timeline = modelTimeline([
		runAt(1, 1, "anthropic", "claude-haiku-4-5"),
		runAt(2, 3, "anthropic", "claude-haiku-4-5", "rejected"),
		runAt(4, 4, "openai", "gpt-5-mini"),
		runAt(5, 6, "anthropic", "claude-haiku-4-5", "failed"),
	]);
	assert.deepEqual(timeline, [
		// Only the accepted run stretches the range: the rejected one covers turns
		// that the model never summarized on this branch.
		{ from: 1, to: 1, model: "anthropic/claude-haiku-4-5", runs: 2, failures: 1 },
		{ from: 4, to: 4, model: "openai/gpt-5-mini", runs: 1, failures: 0 },
		{ from: 5, to: 6, model: "anthropic/claude-haiku-4-5", runs: 1, failures: 1 },
	]);
});

test("findStoreFiles finds a session store by id, whatever its cwd directory", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "dynamite-"));
	const id = identity(agentDir);
	const path = storePathFor(id);
	appendRecords(
		path,
		[
			{
				type: "cursor",
				id: "c1",
				timestamp: "t",
				atHostEntryId: "e5",
				compressedThroughStep: 3,
				protectedTail: { steps: 10, tokens: 20000 },
			},
		],
		{ header: makeHeader(id, "0.1.0", "t") },
	);
	assert.deepEqual(findStoreFiles(agentDir, id.sessionId), [path]);
	assert.deepEqual(
		findStoreFiles(agentDir, "01234567-89ab-cdef-0123-456789abcdef"),
		[],
	);
});

test("a foreign store folds every record regardless of anchors", () => {
	const records = [
		{
			type: "block",
			id: "b1",
			timestamp: "t",
			atHostEntryId: "branch-a",
			blockId: 1,
			originalBlockIds: ["e1"],
			text: "x",
			runId: "r1",
			verified: true,
		},
		{
			type: "block",
			id: "b2",
			timestamp: "t",
			atHostEntryId: "branch-b",
			blockId: 2,
			originalBlockIds: ["e2"],
			text: "y",
			runId: "r2",
			verified: true,
		},
	];
	assert.equal(foldRecords(records, new Set(["branch-a"])).blocks.size, 1);
	assert.equal(foldRecords(records, null).blocks.size, 2);
	assert.equal(foldRecords(records, null).offPath, 0);
});

test("skip the entire reduce record when a group proof is malformed", () => {
  const agentDir = mkdtempSync(join(tmpdir(),"dynamite-"));
  const path = storePathFor(identity(agentDir));
  const timestamp = "2026-09-17T06:38:00.000Z";
  appendRecords(path,[{
    type:"reduce",id:"damaged",timestamp,atHostEntryId:"e",op:"apply",
    targets:[{kind:"message",entryId:"a",callGroup:"broken"},{kind:"message",entryId:"b"}],
  }],{header:makeHeader(identity(agentDir),"0.1.0",timestamp)});
  assert.equal(readRecords(path).some(r=>r.id==="damaged"),false);
});

test("malformed lines are skipped instead of breaking every later request", () => {
	const agentDir = mkdtempSync(join(tmpdir(), "dynamite-store-"));
	const identity = {
		agentDir,
		sessionId: "s1",
		sessionFile: "s1.jsonl",
		cwd: "D:/x",
	};
	const path = storePathFor(identity);
	const header = makeHeader(identity, "0.1.0", "t");
	appendRecords(
		path,
		[
			{
				type: "block",
				id: "b1",
				timestamp: "t",
				atHostEntryId: null,
				blockId: 1,
				originalBlockIds: ["e1"],
				text: "one",
				runId: "r1",
				verified: true,
			},
		],
		{ header },
	);

	// Hand-written damage: not JSON, a JSON array, a record with no type, a reduce
	// with no targets, and a block whose fields have the wrong types.
	appendFileSync(
		path,
		[
			"not json at all",
			"[1,2,3]",
			JSON.stringify({ id: "x", timestamp: "t" }),
			JSON.stringify({
				type: "reduce",
				id: "r",
				timestamp: "t",
				op: "queue",
				targets: [],
			}),
			JSON.stringify({
				type: "block",
				id: "bad",
				timestamp: "t",
				blockId: "1",
				originalBlockIds: ["e9"],
				text: 5,
			}),
			"",
			"",
		].join("\n"),
	);

	const records = readRecords(path);
	assert.equal(records.length, 2); // header + the one good block
	const state = foldRecords(records, null);
	assert.equal(state.blocks.size, 1);
	assert.equal(state.pending.length, 0);
});
