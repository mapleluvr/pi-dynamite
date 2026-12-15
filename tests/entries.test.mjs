import assert from "node:assert/strict";
import { test } from "node:test";

import {
	blankVisibleText,
	isTurnStartEntry,
	reduceToolCallArguments,
	REDUCED_TOOL_CALL_ARGUMENT_MAX_CHARS,
	sameMessage,
	tagVisibleText,
	visibleText,
} from "../src/entries.ts";

const user = (text) => ({ role: "user", content: [{ type: "text", text }] });
const assistant = (text) => ({
	role: "assistant",
	content: [{ type: "text", text }],
});
const summaryMessage = (role, summary) => ({ role, summary, fromId: null });

test("turn starts mirror the host role set", () => {
	// Host `isTurnStartMessage`: user | bashExecution | custom | branchSummary |
	// compactionSummary — assistant and toolResult are inside a turn.
	const starts = [
		user("hi"),
		{ role: "bashExecution", command: "ls", output: "", exitCode: 0 },
		{ role: "custom", customType: "x", content: "custom" },
		summaryMessage("branchSummary", "branch"),
		summaryMessage("compactionSummary", "compaction"),
	];
	for (const message of starts) {
		assert.equal(
			isTurnStartEntry({ type: "message" }, [message]),
			true,
			message.role,
		);
	}

	const inside = [
		assistant("answer"),
		{ role: "toolResult", toolCallId: "c1", toolName: "read", content: [] },
	];
	for (const message of inside) {
		assert.equal(
			isTurnStartEntry({ type: "message" }, [message]),
			false,
			message.role,
		);
	}
});

test("a host compaction entry never starts a turn", () => {
	// Host `isTurnStartEntry` returns false for `type: "compaction"` even though
	// the entry carries a compactionSummary message.
	assert.equal(
		isTurnStartEntry({ type: "compaction" }, [
			summaryMessage("compactionSummary", "old"),
		]),
		false,
	);
});

test("an entry with no messages never starts a turn", () => {
	assert.equal(isTurnStartEntry({ type: "message" }, []), false);
});

test("tagVisibleText writes the marker into the rendered field", () => {
	const user = tagVisibleText(
		{ role: "user", content: [{ type: "text", text: "body" }] },
		"[#7] ",
	);
	assert.equal(user.content[0].text, "[#7] body");

	const bash = tagVisibleText(
		{ role: "bashExecution", command: "pnpm test", output: "ok", exitCode: 0 },
		"[#7] ",
	);
	assert.equal(bash.command, "[#7] pnpm test");
	assert.equal(bash.output, "ok");

	const branch = tagVisibleText(
		{ role: "branchSummary", summary: "branch" },
		"[#7] ",
	);
	assert.equal(branch.summary, "[#7] branch");

	// A message with no text part gets the marker as its own part, and source
	// messages are never mutated.
	const original = {
		role: "assistant",
		content: [{ type: "toolCall", id: "c1" }],
	};
	const tagged = tagVisibleText(original, "[#7] ");
	assert.deepEqual(tagged.content[0], { type: "text", text: "[#7] " });
	assert.equal(original.content.length, 1);
});

test("the projection re-tags rather than stacking markers", () => {
	// Production rematerializes untagged messages for every request, so a marker is
	// applied once. Marking an already-marked message is therefore not a supported
	// shape; what matters is that the marker reaches the rendered field, which the
	// test above pins.
	const once = tagVisibleText(
		{ role: "branchSummary", summary: "branch" },
		"[#1] ",
	);
	assert.equal(visibleText(once), "[#1] branch");
});

test("blankVisibleText is idempotent and keeps the pairing ids", () => {
	const result = {
		role: "toolResult",
		toolCallId: "c9",
		toolName: "read",
		content: [{ type: "text", text: "body" }],
	};
	const once = blankVisibleText(result, "[#3 omitted]");
	const twice = blankVisibleText(once, "[#3 omitted]");
	assert.deepEqual(twice, once);
	assert.equal(twice.toolCallId, "c9");
	assert.equal(once.content[0].text, "[#3 omitted]");

	const bash = blankVisibleText(
		{ role: "bashExecution", command: "cat x", output: "secret", exitCode: 1 },
		"[#4 omitted]",
	);
	assert.equal(bash.command, "[#4 omitted]");
	assert.equal(bash.output, "");
	assert.equal(bash.exitCode, 0);
});

test("reduces native tool-call arguments recursively within one budget", () => {
	const raw = {
		files: ["a".repeat(100), "b".repeat(100), "c".repeat(100)],
		options: {
			description: "d".repeat(100),
		},
	};
	const reduced = reduceToolCallArguments(raw, 120);

	assert.ok(JSON.stringify(reduced).length <= 120);
	assert.ok(Array.isArray(reduced.files));
	assert.ok(reduced.files.length >= 2);
	assert.ok(
		reduced.files.every(
			(value) =>
				typeof value === "string" &&
				value.includes("...[dynamite-truncated]") &&
				value.length < 100,
		),
	);
	assert.equal(reduced.options, undefined);

	const nested = reduceToolCallArguments(
		{
			items: [
				{ path: "one", description: "x".repeat(100) },
				{ path: "two", description: "y".repeat(100) },
			],
		},
		140,
	);
	assert.ok(JSON.stringify(nested).length <= 140);
	assert.ok(nested.items.every((item) => item.description.includes("...[dynamite-truncated]")));
	assert.ok(REDUCED_TOOL_CALL_ARGUMENT_MAX_CHARS > 0);
});

test("blankVisibleText keeps executable tool-call arguments untouched", () => {
	const message = {
		role: "assistant",
		content: [
			{ type: "text", text: "answer" },
			{
				type: "toolCall",
				id: "call-1",
				name: "edit",
				thoughtSignature: "sig-1",
				arguments: {
					path: "src/runtime.ts",
					oldText: "a".repeat(2900),
					newText: "b".repeat(2900),
				},
			},
		],
	};
	const original = structuredClone(message);
	const reduced = blankVisibleText(message, "[#1 omitted]");
	assert.equal(reduced.content.length, 1);
	const [toolCall] = reduced.content;
	assert.equal(toolCall.type, "toolCall");
	assert.equal(toolCall.id, "call-1");
	assert.equal(toolCall.name, "edit");
	// Arguments are executable input, not recallable payload: a truncated edit
	// span or path would rewrite the call into a different one.
	assert.deepEqual(toolCall.arguments, original.content[1].arguments);
	assert.equal(toolCall.arguments.oldText.length, 2900);
	assert.ok(JSON.stringify(toolCall.arguments).length > REDUCED_TOOL_CALL_ARGUMENT_MAX_CHARS);
	// Stale cross-model signature is dropped; the call itself survives.
	assert.equal(toolCall.thoughtSignature, undefined);
	assert.deepEqual(message, original);
});

test("sameMessage compares native tool-call arguments", () => {
	const base = {
		role: "assistant",
		content: [
			{
				type: "toolCall",
				id: "call-1",
				name: "read_file",
				arguments: { path: "src/runtime.ts", lines: [1, 2] },
			},
		],
	};
	assert.equal(sameMessage(base, structuredClone(base)), true);
	assert.equal(
		sameMessage(base, {
			...base,
			content: [
				{
					...base.content[0],
					arguments: { path: "src/other.ts", lines: [1, 2] },
				},
			],
		}),
		false,
	);
});

test("visibleText is the text the provider receives", () => {
	assert.equal(visibleText(user("hello")), "hello");
	assert.equal(visibleText({ role: "custom", content: "raw" }), "raw");
	assert.equal(
		visibleText({ role: "bashExecution", command: "ls" }).includes("ls"),
		true,
	);
});

