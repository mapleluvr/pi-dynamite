import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { registerContextTools } from "../src/context-tools.ts";
import { feedbackFor } from "../src/feedback.ts";
import { fixture } from "./fixture-session.mjs";

function session(t) {
	const f = fixture(), api = {};
	t.after(() => { f.rt.shutdown(); rmSync(f.agentDir, {recursive:true,force:true}); });
	const bind = () => registerContextTools({ registerTool: tool => api[tool.name] = tool }, f.rt, () => f.host);
	bind();
	const call = async (name,args,signal) => {
		const r = await api[name].execute("read",args,signal);
		assert.deepEqual(r.structuredContent, JSON.parse(r.content[0].text));
		return r.structuredContent;
	};
	f.add("user", "💬 evidence\n\"sample\"");
	return {f, call, read: args => call("ctx_expand",args), reopen() { f.reset(); bind(); }};
}

test("status and preview: exact whole JSON budget, no partial plan on overflow", async t => {
	const {f,read} = session(t);
	f.host.feedbackModel = {provider:"example",api:"openai-responses",model:"gpt-6.3-astra"};
	const { countText } = feedbackFor(f.cfg,f.host.feedbackModel,f.agentDir);
	f.rt.queueNote(f.host,{text:"private draft 据💬\n".repeat(16),key:"job"},"w");
	for (const view of ["status","preview"]) {
		const plain = await read({view});
		const full = await read({view,tokenLimit:65536});
		const { tokenCount, estimated, ...fields } = full;
		assert.deepEqual(fields,plain);
		assert.equal(estimated,false);
		assert.equal(countText(JSON.stringify(full)),tokenCount);
		assert.deepEqual(await read({view,tokenLimit:tokenCount}),full);
		const miss = await read({view,tokenLimit:tokenCount-1});
		assert.equal(miss.ok,false);
		assert.equal(miss.reason,"insufficient_budget");
		assert.equal(miss.requiredTokens,tokenCount);
		assert.equal(miss.tokenLimit,tokenCount-1);
		assert.equal(miss.estimated,false);
		assert(!("notes" in miss || "tail" in miss || "writes" in miss));
		assert.doesNotMatch(JSON.stringify(miss),/private draft/);
	}
});

test("estimated budgets and paged reads distinguish no space, no match and a stale cursor", async t => {
	const {f,read,call} = session(t);
	const search = args => call("ctx_search",{query:"evidence",mode:"exact",...args});
	const miss = await read({view:"status",tokenLimit:1});
	assert.equal(miss.estimated,true);
	assert.equal((await read({view:"status",tokenLimit:miss.requiredTokens})).tokenCount,miss.requiredTokens);
	f.add("assistant","evidence");
	const {hits,cursor} = await search({limit:1});
	assert(cursor);
	const {id,version} = hits[0];
	for (const [fn,reason] of [
		[()=>search({cursor:"bad"}),"stale_cursor"],
		[()=>search({query:" "}),"invalid_request"],
		[()=>search({tokenLimit:1}),"insufficient_budget"],
		[()=>read({tag:1,tokenLimit:1}),"insufficient_budget"],
		[()=>read({tag:1,offset:5,limit:1}),"insufficient_budget"],
		[()=>read({tag:1,offset:6}),"invalid_offset"],
		[()=>read({tag:1,offset:10000}),"invalid_offset"],
		[()=>read({tag:55}),"source_unavailable"],
		[()=>read({id,version:version+"x"}),"source_unavailable"],
		[()=>read({tag:1,key:"/result"}),"source_unavailable"],
		[()=>read({id,version,tag:1}),"invalid_request"],
		[()=>read({view:"preview",limit:2}),"invalid_request"],
		[()=>read({view:"status",before:5}),"invalid_request"],
		[()=>read({view:"users",limit:17}),"invalid_request"],
		[()=>read({view:"resume",tokenLimit:1}),"insufficient_budget"],
		[()=>read({view:"notes",tokenLimit:1}),"insufficient_budget"],
	]) {
		const r = await fn();
		assert.equal(r.ok,false,JSON.stringify(r));
		assert.equal(r.reason,reason);
		assert.ok(r.hint);
		assert(!("text" in r));
	}
	const missing = await read({id,version:"withdrawn"});
	assert.equal(missing.complete,false);
	assert.equal(missing.nextOffset,null);
	assert.deepEqual((await search({query:"absent"})).hits,[]);
	assert.equal((await read({id,version})).nextOffset,null);
	assert.equal((await read({tag:1})).text,"user\n💬 evidence\n\"sample\"");
});

test("a cursor from before restart can be discarded and searched again in the same script", async t => {
	const {call,f,reopen} = session(t);
	const args = {query:"evidence",mode:"exact",limit:1};
	f.add("assistant","other evidence");
	const {cursor} = await call("ctx_search",args);
	assert(cursor);
	reopen();
	const expired = await call("ctx_search",{...args,cursor});
	assert.equal(expired.reason,"stale_cursor");
	assert.equal((await call("ctx_search",args)).hits.length,1);
});

test("cancellation, host faults, corrupt indexes and rejected writes remain hard failures", async t => {
	const {f,call,read} = session(t);
	const signal = AbortSignal.abort(new Error("stopped"));
	for (const name of ["ctx_search","ctx_expand"])
		await assert.rejects(()=>call(name,{},signal),/stopped/);
	await assert.rejects(()=>call("ctx_write",{withdraw:"does-not-exist",version:"invalid"}));
	f.rt.reader = () => { throw Error("Source version changed or unavailable"); };
	await assert.rejects(()=>read({tag:123}),/Source version/);
	f.rt.reader = () => ({search() { throw Error("Invalid index snapshot"); }});
	await assert.rejects(()=>call("ctx_search",{query:"a"}),/Invalid index/);
	// A missing caller-specified source is expected in expand. The same error
	// while resolving the search index's own anchor signals inconsistent data.
	f.rt.reader = () => ({search() { throw Error("Source version changed or unavailable"); }});
	await assert.rejects(()=>call("ctx_search",{query:"a"}),/Source version/);
	f.rt.reader = () => ({search() { throw Error("Retrieval scope not indexed"); }});
	await assert.rejects(()=>call("ctx_search",{query:"a"}),/not indexed/);
	f.rt.history = () => { throw Error("Reading budget too small; internal error"); };
	await assert.rejects(()=>read({view:"preview",tokenLimit:1}),/internal error/);
});
