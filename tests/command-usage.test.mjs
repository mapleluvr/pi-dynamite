import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { registerDynamite } from "../index.ts";

const commands = new Map();
registerDynamite(
	{
		on() {},
		registerTool() {},
		registerCommand(name, c) {
			commands.set(name, c);
		},
	},
	tmpdir(),
);
const rejected = async (name, args) => {
	const seen = [];
	// No session/model provided: even reading the profile or checking idle would be a failure.
	await commands.get(name).handler(args, { ui: { notify: (s) => seen.push(s) } });
	assert.equal(seen.length, 1);
	assert.ok(seen[0].includes("/" + name), name + ": " + seen[0]);
};
test("every command provides local help before inspecting the host, including mixed arguments", async () => {
	assert(commands.has("ctx-dig") && commands.has("ctx-flush"));
	for (const name of commands.keys())
		for (const arg of ["-h", " --help ", "cut --help"]) await rejected(name, arg);
});
test("unexpected arguments never start work or partially queue a mixed selection", async () => {
	for (const invalid of ["#4,#0", "#4,9007199254740992", "#4,Write:" + "-".repeat(36)])
		await rejected("ctx-reduce", invalid);
	for (const [name, arg] of Object.entries({
		"ctx-info": "--full extra",
		"ctx-check": "--bad",
		"ctx-reduce": "#4,bad",
		"ctx-dig": "--unknown",
		"ctx-flush": "all",
		dynamite: "typo",
		"ctx-takeover": "cut extra",
		"ctx-cancel": "#7",
		"ctx-continue": "yes",
	}))
		await rejected(name, arg);
});
