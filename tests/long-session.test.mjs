import {test} from "node:test";
import assert from "node:assert/strict";
import {rmSync} from "node:fs";
import {fixture} from "./fixture-session.mjs";
import {cachedCounter} from "../src/material.ts";
import {registerContextTools} from "../src/context-tools.ts";

function session(t) {
	const f = fixture(), api = {};
	t.after(() => { f.rt.shutdown(); rmSync(f.agentDir, {recursive:true,force:true}); });
	registerContextTools({registerTool: t => api[t.name] = t}, f.rt, () => f.host);
	return { f, async read(args) {
		const r = await api.ctx_expand.execute("read", args);
		return JSON.parse(r.content[0].text);
	} };
}

test("a long scan does not evict the next item; new material pays for itself once", () => {
	let misses = 0;
	const count = cachedCounter(x => {misses++; return x.length;});
	for (let pass = 0; pass < 3; pass++) {
		count.beginPass?.();
		for (let i = 0; i < 40000+pass; i++) assert.equal(count("a"+i), String(i).length+1);
		assert.equal(misses,40000+pass);
	}
	// A fresh admission snapshot omits the projected-only texts.
	count.beginPass(); count("branch"); count.beginPass(); count("branch"); count("a1");
	assert.equal(misses,40003);
	count.beginPass(); count("a0");
	assert.equal(misses,40004);
});

test("history: bounded newest-first views page without gaps, including escaped text", async t => {
	const {f,read} = session(t);
	for(let i=1;i<=23;i++) f.add("user", i+"据💬\n".repeat(90));
	const tags = [];
	let before;
	do {
		const p = await read({view:"users",limit:6,before,tokenLimit:420});
		assert(p.users.length && p.users.length<=6);
		assert(p.tokenCount <= 420);
		assert.equal(p.estimated,true);
		assert(!JSON.stringify(p).includes("\\ud83d"));
		tags.push(...p.users.map(r=>r.tag));
		before=p.nextBefore;
	} while (before);
	assert.deepEqual(tags,Array.from({length:23},(_,i)=>23-i));
	const resume=await read({view:"resume",limit:3,tokenLimit:500});
	assert(resume.users.length>0 && resume.users.length<=3 && resume.tokenCount<=500);
	assert.equal((await read({view:"users",tokenLimit:2})).reason, "insufficient_budget");
	assert.equal((await read({view:"users",offset:1})).reason, "invalid_request");
	assert.equal((await read({view:"resume",before:3})).reason, "invalid_request");
});

test("status uses the same live forecast as preview without workbench material and tail", async t => {
	const {f,read}=session(t);
	f.add("user","plan"); f.add("assistant","heavy ".repeat(500));
	f.add("assistant","step"); f.add("assistant","end");
	f.rt.queueNote(f.host,{text:"private draft",key:"job"},"w");
	f.rt.reduce([{kind:"message",ordinal:2}],"model",f.host);
	const preview=await read({view:"preview"});
	const status=await read({view:"status"});
	for(const key of ["before","after","net","notes","ready","waiting","awaitingResults"])
		assert.deepEqual(status[key],preview[key],key);
	assert.ok(status.after<status.before);
	assert(!JSON.stringify(status).includes("private draft"));
	assert(!("tail" in status || "marks" in status));
	f.rt.queueNote(f.host,{text:"new ".repeat(900),key:"job"},"w2");
	assert((await read({view:"status"})).after>status.after);
});

test("the calling turn can read its own sent forecast without rebuilding the transcript; edits invalidate it", async t => {
	const {f,read}=session(t);
	const route = { provider:"example", api:"openai-responses", model:"gpt-6.3-astra", contextWindow:272000, maxTokens:9000 };
	f.host.feedbackModel=route;
	f.add("user","task"); f.add("assistant","body ".repeat(110));
	f.add("assistant","done"); f.add("assistant","waiting");
	f.rt.reduce([{kind:"message",ordinal:2}],"model",f.host);
	const live=await read({view:"preview"});
	f.project();
	f.rt.admit(f.host,{model:route.model,input:[{role:"user",content:"task"}]}, route);
	const reply = {...route,role:"assistant",stopReason:"toolUse",
		content:[{type:"toolCall",id:"cc",name:"codemode",arguments:{code:"probe"}}],
		usage:{input:1300,cacheRead:0,cacheWrite:0,output:10,totalTokens:1310}};
	f.rt.requestFinished(true,1300,undefined,reply);
	f.add("assistant","",reply);
	const entries=f.host.contextEntries;
	f.host.contextEntries=()=>{throw Error("expensive projection")};
	const sample=await read({view:"status"});
	assert.equal(sample.asOf,"request");
	for (const tokenLimit of [400,340]) {
		const {tokenCount,estimated,...bounded} = await read({view:"status",tokenLimit});
		assert.deepEqual(bounded,sample);
		assert(tokenCount>0 && tokenCount<=tokenLimit);
		assert.equal(estimated,false);
		assert.equal((await read({view:"status",tokenLimit:1})).requiredTokens,tokenCount);
	}
	for(const k of ["before","after","notes"]) assert.deepEqual(sample[k],live[k]);
	f.host.contextEntries=entries;
	f.entries.at(-1).message.content=[{type:"text",text:"sibling"}];
	assert.equal((await read({view:"status"})).asOf,"current");
	f.entries.at(-1).message.content=reply.content;
	f.rt.queueNote(f.host,{text:"recheck",key:"h"},"cc/1");
	assert.equal((await read({view:"status"})).asOf,"current");
	assert.equal((await read({view:"status"})).notes.length,1);
});
