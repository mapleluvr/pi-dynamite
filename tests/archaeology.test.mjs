import assert from "node:assert/strict";
import { test } from "node:test";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
	linkSync,
	utimesSync,
	unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverHistory } from "../src/archaeology.ts";
import { registerArchaeology } from "../src/archaeology-pi.ts";

function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "pi-dig-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dir = join(root, "sessions");
	mkdirSync(dir);
	const scope = { dir, cwd: root, sessionId: "current" };
	function save(id, entries, cwd = root, name = id, folder = dir) {
		const file = join(folder, name + ".jsonl");
		writeFileSync(
			file,
			[{ type: "session", version: 3, id, cwd }, ...entries].map((e) => JSON.stringify(e)).join("\r\n") +
				"\r\n",
		);
		return file;
	}
	return { scope, save };
}

const msg = (id, parentId, role, text, extra = {}) => ({
	type: "message",
	id,
	parentId,
	message: { role, content: [{ type: "text", text }], ...extra },
});
const sample = [
	msg("a", null, "user", "Revisit earlier constraints"),
	msg("b", "a", "assistant", "wrong fork answer"),
	msg("c", "a", "user", "改用单写入者，取消发布"),
	msg("d", "c", "assistant", "", {
		content: [
			{ type: "thinking", thinking: "private reasoning" },
			{ type: "toolCall", name: "test", arguments: { token: "private arguments" } },
		],
	}),
	msg("e", "d", "toolResult", "actual test failed", {
		toolName: "test",
		isError: true,
		details: "private details",
	}),
	msg("f", "e", "assistant", "Old report #12 is stale"),
	msg("g", "f", "system", "private system"),
	{
		type: "custom_message",
		id: "h",
		parentId: "g",
		content: "old reminder",
		customType: "magic-context:ceiling-nudge",
	},
	msg("i", "h", "toolResult", "other archived session", { toolName: "ctx_dig" }),
];

test("preserve a failed lookup even when Pi recorded an empty tool name, without inventing a match", async (t) => {
	const { scope, save } = fixture(t);
	const text = "before\\n" + "长".repeat(90000) + "\u2028line\u2029after";
	save("lookup", [
		msg("u", null, "user", text),
		msg("f", "u", "toolResult", "Tool  not found", { toolName: "", isError: true }),
		msg("r", "f", "toolResult", "no name or failure", { toolName: "" }),
	]);
	const book = await discoverHistory(scope);
	const { source } = (await book.query({})).sessions[0];
	const history = await book.query({ source });
	assert.deepEqual(
		history.entries.map((e) => e.entry),
		["u", "f"],
	);
	const result = await book.query({ source, entry: "f" });
	assert.equal(result.error, true);
	assert.equal(result.tool, "");
	assert.equal(result.text, "Tool  not found");
	const hit = (await book.query({ source, query: "line" })).entries[0];
	assert.equal(hit.offset, text.indexOf("line"));
	assert.equal((await book.query({ source, entry: "u", offset: hit.offset })).text, "line\u2029after");
});

test("only a fresh command can enable a dig, and an intervening branch change revokes even an in-flight read", async (t) => {
	const { scope, save } = fixture(t);
	save("old", sample);
	const hooks = {};
	let dig, cmd, message;
	let active = ["read"];
	const ctx = {
		cwd: scope.cwd,
		model: {},
		isIdle: () => true,
		hasPendingMessages: () => false,
		ui: { notify: (reason) => assert.fail(reason) },
		sessionManager: {
			getSessionDir: () => scope.dir,
			getSessionId: () => scope.sessionId,
			getEntries: () => [{ type: "custom_message", customType: "hello" }],
			getHeader: () => ({}),
			getLeafId: () => null,
		},
	};
	registerArchaeology(
		{
			on: (name, fn) => {
				hooks[name] = fn;
			},
			registerTool: (def) => {
				dig = def;
			},
			registerCommand: (_, def) => {
				cmd = def;
			},
			getActiveTools: () => active,
			setActiveTools: (names) => {
				active = names;
			},
			sendMessage: (m, opts) => {
				assert(opts.triggerTurn);
				message = m;
			},
		},
		() => true,
	);
	const read = () => dig.execute("test", {}, undefined, undefined, ctx);
	assert.equal(dig.defaultActive, false);
	await assert.rejects(read(), /ctx-dig/);
	await cmd.handler("", ctx);
	await assert.rejects(read(), /ctx-dig/);
	hooks.before_agent_start({ messageType: "custom", message }, ctx);
	assert.deepEqual(active, ["read", "ctx_dig"]);
	assert.match((await read()).content[0].text, /改用单写入者/);
	active.push("another-plugin");
	const pending = read();
	hooks.session_tree();
	await assert.rejects(pending);
	assert.deepEqual(active, ["read", "another-plugin"]);
	// The original custom message alone does not confer access on replay.
	hooks.before_agent_start({ messageType: "custom", message }, ctx);
	await assert.rejects(read(), /ctx-dig/);
	await cmd.handler("retry", ctx);
	hooks.before_agent_start({ messageType: "custom", message }, ctx);
	hooks.agent_end();
	assert.deepEqual(active, ["read", "another-plugin"]);
	await assert.rejects(read(), /ctx-dig/);
});

test("dig only reads the active path in this cwd, excludes itself and plugin internals, leaves source bytes alone", async (t) => {
	const { scope, save } = fixture(t);
	const f = save("old", sample);
	const before = readFileSync(f);
	save("current", sample);
	save("outside", sample, scope.cwd + "-other");
	mkdirSync(join(scope.dir, "child"));
	save("worker", sample, scope.cwd, "worker", join(scope.dir, "child"));
	const book = await discoverHistory(scope);
	assert.equal(book.size, 1);
	const list = await book.query({});
	assert.match(JSON.stringify(list), /改用单写入者/);
	assert.match(JSON.stringify(list), /Old report/);
	const { source } = list.sessions[0];
	const recent = await book.query({ source });
	assert.doesNotMatch(JSON.stringify(recent), /wrong fork|private|old reminder|other archived/);
	assert.deepEqual(
		recent.entries.map((e) => e.entry),
		["a", "c", "e", "f"],
	);
	const hits = await book.query({ source, query: "test failed" });
	assert.equal(hits.entries.length, 1);
	assert.equal(hits.entries[0].error, true);
	assert.equal(hits.entries[0].tool, "test");
	const evidence = await book.query({ source, entry: hits.entries[0].entry });
	assert.equal(evidence.text, "actual test failed");
	assert.equal(evidence.source, source);
	for (const entry of ["12", "b", "d", "g", "h", "i"]) {
		await assert.rejects(book.query({ source, entry }), /entry/i);
	}
	await assert.rejects(book.query({ source: "../other" }), /source/i);
	assert.deepEqual(readFileSync(f), before);
});

test("dig binds versions, does not follow aliases or stale sources, reports corrupt trees without exposing partial results", async (t) => {
	const { scope, save } = fixture(t);
	const f = save("old", sample);
	const outside = save("else", sample, scope.cwd, "outside", scope.cwd);
	linkSync(outside, join(scope.dir, "linked.jsonl"));
	const book = await discoverHistory(scope);
	assert.equal(book.size, 1);
	const { source } = (await book.query({})).sessions[0];
	appendFileSync(f, '{"type":"message"');
	await assert.rejects(book.query({ source, entry: "c" }), /changed|unavailable/i);
	save("bad-parent", [msg("a", "lost", "user", "not a root")]);
	save("duplicate", [sample[0], sample[0]]);
	const res = await (await discoverHistory(scope)).query({});
	assert.equal(res.sessions.length, 0);
	assert.equal(res.skipped, 4); // also count the refused hardlink
	assert.doesNotMatch(JSON.stringify(res), /lost|private|not a root|Revisit/);
});

test("dig finds an old topic in mid-conversation without exposing unrelated tasks, excluded branches or tool noise", async (t) => {
	const { scope, save } = fixture(t);
	const old = save("target", [
		msg("first", null, "user", "Other task"),
		msg("middle", "first", "user", "恢复 Ticket-443 的处理"),
		msg("answer", "middle", "assistant", "Ticket-443 processed"),
		msg("last", "answer", "user", "好"),
	]);
	utimesSync(old, 100, 100);
	for (let n = 0; n < 16; n++)
		save("unrelated" + n, [
			msg("u", null, "user", "UNRELATED"),
			msg("s", "u", "assistant", "Ticket-443 old branch"),
			msg("t", "u", "toolResult", "Ticket-443 unrelated log", { toolName: "read" }),
		]);
	const book = await discoverHistory(scope);
	let page = await book.query({ query: "Ticket-443" });
	assert.deepEqual(page.sessions, []);
	assert.ok(page.nextOffset > 0);
	page = await book.query({ query: "Ticket-443", offset: page.nextOffset });
	assert.equal(page.nextOffset, null);
	assert.deepEqual(
		page.sessions.map((x) => x.sessionId),
		["target"],
	);
	assert.equal(page.sessions[0].match.entry, "middle");
	assert.doesNotMatch(JSON.stringify(page), /Other task|UNRELATED/);
	const { source } = page.sessions[0];
	assert.equal((await book.query({ source, entry: "middle" })).text, "恢复 Ticket-443 的处理");
	unlinkSync(old);
	await assert.rejects(
		book.query({ source }),
		(err) => /unavailable/.test(err.message) && !err.message.includes(scope.dir),
	);
});

test("dig can go back beyond the newest sources and read long Unicode evidence at the match", async (t) => {
	const { scope, save } = fixture(t);
	const full = "📋".repeat(10000) + "Unique-Finding " + "边界".repeat(6000);
	for (let n = 0; n < 8; n++)
		save("old" + n, [msg("x", null, "user", "Review " + n), msg("y", "x", "assistant", full)]);
	const book = await discoverHistory(scope);
	const found = new Set();
	let offset = 0;
	do {
		const page = await book.query({ offset });
		assert.ok(JSON.stringify(page).length < 8000);
		for (const { source } of page.sessions) found.add(source);
		offset = page.nextOffset;
	} while (offset !== null);
	assert.equal(found.size, 8);
	const [source] = found;
	const hit = (await book.query({ source, query: "Unique-Finding" })).entries[0];
	assert.match(hit.preview, /Unique-Finding/);
	assert.equal(hit.offset, 20000);
	let text = "";
	offset = 0;
	do {
		const page = await book.query({ source, entry: "y", offset });
		assert.ok(page.text.length > 0 && page.text.length <= 4096);
		assert.ok(page.text.isWellFormed());
		text += page.text;
		offset = page.nextOffset;
	} while (offset !== null);
	assert.equal(text, full);
	await assert.rejects(book.query({ source, entry: "y", offset: 1 }), /offset/i);
	await assert.rejects(book.query({ entry: "y" }), /source/i);
	await assert.rejects(book.query({}, AbortSignal.abort()));
});
