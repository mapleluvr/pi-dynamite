import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { writeConfig } from "../src/config.ts";
import { createPiHostView } from "../src/pi-adapter.ts";
import { DynamiteRuntime } from "../src/runtime.ts";
import { buildSnapshot } from "../src/snapshot.ts";

const entry = (id, role, text, parentId = null) => ({
	type: "message",
	id,
	parentId,
	timestamp: "2026-09-17T06:34:27.000Z",
	message: { role, content: [{ type: "text", text }] },
});

const entries = [
	entry("e1", "user", "stored text"),
	entry("e2", "assistant", "omitted by a context edit", "e1"),
	entry("e3", "assistant", "latest answer", "e2"),
];
const editedMessage = {
	role: "user",
	content: [{ type: "text", text: "canonical edited text" }],
};
const latestMessage = entries[2].message;

function context() {
	const notifications = [];
	return {
		notifications,
		value: {
			cwd: "D:\\work",
			mode: "tui",
			sessionManager: {
				getSessionId: () => "session-1",
				getSessionFile: () => "session-1.jsonl",
				getCwd: () => "D:\\work",
				getHeader: () => ({ parentSession: "parent-1" }),
				getLeafId: () => "e3",
				getEntries: () => entries,
				buildSessionProjection: () => ({
					entries: [
						{ sourceEntry: entries[0], messages: [editedMessage] },
						{ sourceEntry: entries[1], messages: [] },
						{ sourceEntry: entries[2], messages: [latestMessage] },
					],
				}),
			},
			getContextUsage: () => ({
				tokens: null,
				percent: null,
				contextWindow: 200000,
			}),
			ui: {
				notify: (message, level) => notifications.push({ message, level }),
			},
		},
	};
}

test("a stale host ctx cannot throw out of a background notification", () => {
	const { value } = context();
	// Pi invalidates a captured ctx at session shutdown/replacement, and the error
	// arrives while a background compression is finishing — long after the hook that
	// captured the ctx returned. A notification is best-effort UI; it must never
	// escape as an unhandled rejection and take the process down with it.
	value.ui.notify = () => {
		throw new Error(
			"This extension ctx is stale after session replacement or reload.",
		);
	};
	const view = createPiHostView(value, () => []);
	assert.doesNotThrow(() => view.notify("compaction ready", "info"));
});

test("Pi view keeps raw ordinals while aligning to the edited session projection", () => {
	const { value } = context();
	const view = createPiHostView(value, (source) =>
		source.type === "message" ? [source.message] : [],
	);
	const snapshot = buildSnapshot({
		agentDir: "D:\\agent",
		session: view.session(),
		leafId: view.leafId(),
		fileEntries: view.fileEntries(),
		contextEntries: view.contextEntries(),
		toMessages: view.toMessages,
		toContextMessages: view.toContextMessages,
		protectedTail: { steps: 2, tokens: 20000 },
	});

	assert.deepEqual([...snapshot.ordinals], [
		["e1", 1],
		["e2", 2],
		["e3", 3],
	]);
	assert.deepEqual(snapshot.visible.map((item) => item.entryId), ["e1", "e3"]);
	assert.equal(snapshot.visible[0].messages[0].content[0].text, "canonical edited text");
	assert.equal(snapshot.visible[1].ordinal, 3);
	assert.deepEqual(view.usage(), { contextWindow: 200000 });
	assert.equal(view.session().parentSession, "parent-1");
});

test("Pi context projection excludes system messages restored by the host", () => {
	const { value, notifications } = context();
	const systemEntry = {
		type: "message",
		id: "system-entry",
		parentId: null,
		message: {
			role: "system",
			content: [{ type: "text", text: "Pi-owned system prompt" }],
		},
	};
	const piEntries = [
		systemEntry,
		{ ...entries[0], parentId: systemEntry.id },
		...entries.slice(1),
	];
	value.sessionManager.getEntries = () => piEntries;
	value.sessionManager.buildSessionProjection = () => ({
		entries: [
			{ sourceEntry: systemEntry, messages: [systemEntry.message] },
			{ sourceEntry: piEntries[1], messages: [editedMessage] },
			{ sourceEntry: piEntries[2], messages: [] },
			{ sourceEntry: piEntries[3], messages: [latestMessage] },
		],
	});
	const view = createPiHostView(value, (source) =>
		source.message ? [source.message] : [],
	);
	const agentDir = mkdtempSync(join(tmpdir(), "dynamite-pi-context-"));
	writeConfig(agentDir, {
		enabled: true,
		autoCompress: false,
		threshold: { mode: "percentage", percentage: 65 },
		protectedTail: { steps: 2, tokens: 20_000 },
		queueThresholdTokens: 30_000,
	});
	const runtime = new DynamiteRuntime({ agentDir, version: "0.1.0" });

	const projected = runtime.onContext([editedMessage, latestMessage], view);

	assert.deepEqual(
		projected.map((message) => message.content?.[0]?.text),
		["[#1] canonical edited text", "latest answer\n\n[#3]"],
	);
	assert.deepEqual(notifications, []);
});

test("Pi context leaves bash executions excluded from provider context untagged", () => {
	const { value } = context();
	const bashMessage = {
		role: "bashExecution",
		command: "secret-command",
		output: "secret output",
		exitCode: 0,
		cancelled: false,
		truncated: false,
		excludeFromContext: true,
		timestamp: 1,
	};
	const bashEntry = {
		type: "message",
		id: "bash-1",
		parentId: null,
		message: bashMessage,
	};
	const userEntry = entry("user-1", "user", "visible question", "bash-1");
	const assistantEntry = entry("assistant-1", "assistant", "visible answer", "user-1");
	const piEntries = [bashEntry, userEntry, assistantEntry];
	value.sessionManager.getEntries = () => piEntries;
	value.sessionManager.getLeafId = () => "assistant-1";
	value.sessionManager.buildSessionProjection = () => ({
		entries: piEntries.map((sourceEntry) => ({
			sourceEntry,
			messages: [sourceEntry.message],
		})),
	});
	const view = createPiHostView(value, (source) =>
		source.message ? [source.message] : [],
	);
	const agentDir = mkdtempSync(join(tmpdir(), "dynamite-pi-excluded-bash-"));
	writeConfig(agentDir, {
		enabled: true,
		autoCompress: false,
		threshold: { mode: "percentage", percentage: 65 },
		protectedTail: { steps: 2, tokens: 20_000 },
		queueThresholdTokens: 30_000,
	});
	const runtime = new DynamiteRuntime({ agentDir, version: "0.1.0" });

	const projected = runtime.onContext(
		[bashMessage, userEntry.message, assistantEntry.message],
		view,
	);

	assert.deepEqual(projected, [
		bashMessage,
		{
			...userEntry.message,
			content: [{ type: "text", text: "[#1] visible question" }],
		},
		{
			...assistantEntry.message,
			content: [{ type: "text", text: "visible answer\n\n[#2]" }],
		},
	]);

	const snapshot = buildSnapshot({
		agentDir,
		session: view.session(),
		leafId: view.leafId(),
		fileEntries: view.fileEntries(),
		contextEntries: view.contextEntries(),
		toMessages: view.toMessages,
		toContextMessages: view.toContextMessages,
		protectedTail: { steps: 2, tokens: 20_000 },
	});
	assert.deepEqual([...snapshot.ordinals], [
		["user-1", 1],
		["assistant-1", 2],
	]);
	assert.deepEqual(
		snapshot.alignmentEntries.map((item) => item.entryId),
		["bash-1", "user-1", "assistant-1"],
	);
	assert.deepEqual(snapshot.visible.map((item) => item.entryId), [
		"user-1",
		"assistant-1",
	]);
	assert.equal(snapshot.stepByEntry.has("bash-1"), false);
	assert.equal(snapshot.turnByEntry.has("bash-1"), false);
	assert.equal(snapshot.tokensByEntry.has("bash-1"), false);
	assert.equal(snapshot.protectedIds.has("bash-1"), false);
});

test("retry controls keep raw positions but never become turns, including on reopen", () => {
	const { value } = context();
	const fixture = [
		{ role: "user", content: "original" },
		{ role: "assistant", content: [], stopReason: "aborted" },
		{ role: "custom", customType: "__retry_trigger", display: false, content: "Retrying." },
		{ role: "assistant", content: [], stopReason: "aborted" },
		{ role: "custom", customType: "__retry_trigger", display: false, content: "Retrying." },
		{ role: "user", content: "follow up" },
	];
	const sources = fixture.map((message, i) => ({
		type: message.role === "custom" ? "custom_message" : "message",
		id: "r" + i,
		parentId: i ? "r" + (i - 1) : null,
		message,
		...(message.role === "custom" ? message : {}),
	}));
	value.sessionManager.getEntries = () => sources;
	value.sessionManager.getLeafId = () => "r5";
	value.sessionManager.buildSessionProjection = () => ({
		entries: sources.map(sourceEntry => ({ sourceEntry, messages: [sourceEntry.message] })),
	});
	const view = createPiHostView(value, e => [e.message]);
	const snapshot = buildSnapshot({
		records: [], agentDir: "profile", session: view.session(), leafId: view.leafId(),
		fileEntries: view.fileEntries(), contextEntries: view.contextEntries(),
		toMessages: view.toMessages, toContextMessages: view.toContextMessages,
		protectedTail: { steps: 2, tokens: 20_000 },
	});
	assert.deepEqual([...snapshot.ordinals.values()], [1, 2, 3, 4, 5, 6]);
	assert.deepEqual(snapshot.visible.map(e => e.ordinal), [1, 2, 4, 6]);
	assert.deepEqual(snapshot.alignmentEntries, snapshot.visible);
	assert.equal(snapshot.turnByEntry.get("r5"), 2);
	assert.equal(snapshot.tokensByEntry.has("r2"), false);
	assert.equal(view.toMessages(sources[4])[0].content, "Retrying.");
});

test("a hidden message, same text, or same custom type alone is not a retry control", () => {
	const { value } = context();
	const trigger = { role: "custom", customType: "__retry_trigger", display: false, content: "Retrying." };
	for (const override of [
		{ role: "user" }, { customType: "other" }, { display: true }, { content: "Retrying. Additional task" },
		{ details: { task: true } }, { content: [{ type: "text", text: "Retrying." }] },
	]) {
		const message = { ...trigger, ...override };
		const source = { ...message, type: "custom_message", id: "control" };
		const view = createPiHostView(value, () => [message]);
		assert.deepEqual(view.toContextMessages(source), [message]);
	}
});

test("Pi view preserves hidden session entries and degrades when usage is unknown", () => {
	const { value } = context();
	value.getContextUsage = () => ({ tokens: null, percent: null, contextWindow: null });
	const view = createPiHostView(value, (source) =>
		source.type === "message" ? [source.message] : [],
	);

	assert.deepEqual(view.fileEntries(), entries);
	assert.deepEqual(view.contextEntries(), entries);
	assert.equal(view.usage(), undefined);
	assert.deepEqual(view.toMessages(entries[0]), [entries[0].message]);
	assert.deepEqual(view.toContextMessages(entries[0]), [editedMessage]);
});
