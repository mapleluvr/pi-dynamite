import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { formatTarget, parseTags } from "../src/tags.ts";
import { DYNAMITE_VERSION } from "../src/version.ts";

test("single tags in both numbering spaces", () => {
	const parsed = parseTags("3 #4 Compaction:5");
	assert.deepEqual(parsed.invalid, []);
	assert.deepEqual(parsed.targets, [
		{ kind: "message", ordinal: 3 },
		{ kind: "message", ordinal: 4 },
		{ kind: "block", blockId: 5 },
	]);
});

test("ranges expand and stay in their own space", () => {
	const parsed = parseTags("2-4, Compaction:7-8");
	assert.deepEqual(parsed.targets, [
		{ kind: "message", ordinal: 2 },
		{ kind: "message", ordinal: 3 },
		{ kind: "message", ordinal: 4 },
		{ kind: "block", blockId: 7 },
		{ kind: "block", blockId: 8 },
	]);
});

test("ranges also accept the .. form and duplicate tags collapse", () => {
	const parsed = parseTags("5..7, 6, #5");
	assert.deepEqual(parsed.targets, [
		{ kind: "message", ordinal: 5 },
		{ kind: "message", ordinal: 6 },
		{ kind: "message", ordinal: 7 },
	]);
});

test("a spaced Reasoning prefix never promotes its number to a whole-message mark", () => {
	const { targets, invalid } = parseTags("Reasoning: 12, Reasoning:13-14; reasoning:12 #14 Compaction:3");
	assert.deepEqual(invalid, []);
	assert.deepEqual(targets.map(formatTarget), ["Reasoning:12", "Reasoning:13", "Reasoning:14", "#14", "Compaction:3"]);
});

test("both endpoints of a spaced reasoning range stay partial, including reversed ranges", () => {
	const { targets, invalid } = parseTags("Reasoning: #12 - 14, Reasoning:16.. 17; Reasoning:24 - 20 #25");
	assert.deepEqual(targets.map(formatTarget), [
		"Reasoning:12", "Reasoning:13", "Reasoning:14", "Reasoning:16", "Reasoning:17", "#25",
	]);
	assert.deepEqual(invalid, ["Reasoning:24-20"]);
});

test("labels round-trip through formatTarget", () => {
	assert.equal(formatTarget({ kind: "message", ordinal: 9 }), "#9");
	assert.equal(formatTarget({ kind: "block", blockId: 2 }), "Compaction:2");
});

test("garbage fragments are reported, valid ones survive", () => {
	const parsed = parseTags("3, banana, 9-4, , Compaction:");
	assert.deepEqual(parsed.targets, [{ kind: "message", ordinal: 3 }]);
	assert.deepEqual(parsed.invalid, ["banana", "9-4", "Compaction:"]);
});

test("is case insensitive for the compaction prefix", () => {
	const parsed = parseTags("compaction:12");
	assert.deepEqual(parsed.targets, [{ kind: "block", blockId: 12 }]);
});

test("version constant matches package.json", () => {
	const pkg = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf8"),
	);
	assert.equal(DYNAMITE_VERSION, pkg.version);
});
