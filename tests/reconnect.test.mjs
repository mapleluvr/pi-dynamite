import assert from "node:assert/strict";
import { test } from "node:test";
import { rmSync } from "node:fs";
import { fixture } from "./fixture-session.mjs";
import { registerContextTools } from "../src/context-tools.ts";
import { executeCodemode } from "../node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/execute.js";

export function history(t) {
	const f = fixture();
	t.after(() => {
		f.rt.shutdown();
		rmSync(f.agentDir, { recursive: true, force: true });
	});
	const api = new Map();
	registerContextTools({ registerTool: (tool) => api.set(tool.name, tool) }, f.rt, () => f.host);
	const call = async (name, args, id = "rpc") =>
		JSON.parse((await api.get(name).execute(id, args)).content[0].text);
	return { f, api, call };
}

test("QuickJS: two confirmed Writes survive wrapper failure, unexecuted code stays out; the failed store is independent", async (t) => {
	const { f, api } = history(t);
	f.add("user", "check pilot");
	const code = `await tools.ctx_write({text:"test waiting",key:"job"});
 await tools.ctx_write({text:"already dispatched",key:"job"});
 store("changed",1);throw new Error("wrapper failed");
 await tools.ctx_write({text:"not reached"})`;
	f.add("assistant", "", { content: [{ type: "toolCall", id: "outer", name: "codemode", arguments: { code } }] });
	let n = 0;
	const ctx = {
		tools: [...api.values()],
		sessionManager: { getBranch: () => [] },
		executeTool: async (name, args) => {
			const id = "outer/" + ++n;
			return { toolCall: { id }, result: await api.get(name).execute(id, args), isError: false };
		},
	};
	const result = await executeCodemode("outer", { code }, new AbortController().signal, undefined, ctx);
	assert.equal(n, 2);
	assert.match(JSON.stringify(result.content), /wrapper failed/);
	f.reset();
	const data = f.rt.history(f.host, "preview");
	assert.equal(data.writes.length, 1);
	assert.equal(data.writes[0].revision, 2);
	assert.equal(data.writes[0].text, "already dispatched");
});
test("a rare literal past the cold chunk budget resolves without indexing unrelated files", (t) => {
	const { f } = history(t);
	// A single off-topic result can dominate a cold exact scan.
	f.add("user", "old");
	f.add("assistant", " ".repeat(16780000));
	f.add("user", "[计划] KEY_67");
	f.add("assistant", "key_67");
	const reader = f.rt.reader(f.host);
	const result = reader.search({ query: "KEY_67", mode: "exact", limit: 1 });
	assert.equal(result.complete, true);
	assert.equal(result.hits.length, 1);
	const more = reader.search({ query: "KEY_67", mode: "exact", cursor: result.cursor });
	assert.equal(more.hits.length, 1);
	assert.notEqual(more.hits[0].id, result.hits[0].id);
	assert.equal(reader.search({ query: "[计划]", mode: "exact" }).hits.length, 1);
	assert.equal(reader.search({ query: "key.*", mode: "exact" }).hits.length, 0);
});

test("first search in nested Codemode excludes the calling script; real QuickJS reads through the final page", async (t) => {
	const { f, api } = history(t);
	for (let i = 0; i < 360; i++) f.add("assistant", "unrelated " + i);
	f.add("user", "RL58 " + "证据💬".repeat(60));
	const code = `const {hits,complete}=JSON.parse(await tools.ctx_search({query:"RL58",mode:"exact"}));
 const {id,version}=hits[0];let offset=0,doc="";
 do { const page=JSON.parse(await tools.ctx_expand({id,version,offset,limit:50})); doc+=page.text; offset=page.nextOffset }while(offset!==null);
 return [hits.length, complete, doc]`;
	f.add("assistant", "", { content: [{ type: "toolCall", id: "outer", name: "codemode", arguments: { code } }] });
	const ctx = {
		tools: [...api.values()],
		sessionManager: { getBranch: () => [] },
		executeTool: async (name, args) => ({
			toolCall: { id: name },
			result: await api.get(name).execute("id", args),
			isError: false,
		}),
	};
	const reply = await executeCodemode("outer", { code }, new AbortController().signal, undefined, ctx);
	const text = reply.content.map((c) => c.text).join("");
	assert.match(text, /1,\s*true,/);
	assert(text.includes("证据💬".repeat(60)));
	f.add("toolResult", "done", { toolCallId: "outer", toolName: "codemode" });
	const again = f.rt.reader(f.host).search({ query: "RL58", mode: "exact" });
	assert.equal(again.hits.length, 2, "completed script remains history");
});
