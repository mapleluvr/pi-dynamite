import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { fixture } from "./fixture-session.mjs";
import { contextSummary } from "../src/prompt.ts";
import { workbenchPanel } from "../src/workbench.ts";
import { digest, inspectJournal, journalPath } from "../src/journal.ts";

function setup(t,base=800,old=200) {
	const f = fixture();
	t.after(() => { f.rt.shutdown(); rmSync(f.agentDir, {recursive:true,force:true}); });
	const route = { provider:"proxy", model:"gpt-6.3-astra", api:"openai-codex-responses",
		contextWindow:272000, maxTokens:128000, baseUrl:"https://host.invalid/private" };
	const notices = [];
	Object.assign(f.host, {feedbackModel:route, endpoint:route.baseUrl, contextWindow:route.contextWindow,
		maxTokens:route.maxTokens,notify:(message,level)=>notices.push([level,message])});
	f.add("user"," data".repeat(base));
	f.add("assistant"," old".repeat(old));
	f.add("user","next");
	f.add("assistant","ok");
	f.add("user","current");
	function prepare(limit, fit) {
		f.project();
		const payload = { model:route.model, input:[{role:"user",content:"work"}],
			...(limit && {max_output_tokens:limit}) };
		const expected = structuredClone(payload);
		const sent = f.rt.admit(f.host,payload,route,fit && {value:fit,field:"max_output_tokens",fingerprint:digest([route,payload])});
		if (fit) expected.max_output_tokens = fit;
		assert.deepEqual(sent,expected);
	}
	function finish(input,stopReason="stop") {
		const reply = {...route,role:"assistant",stopReason,timestamp:f.entries.length,content:[{type:"text",text:"reply"}],
			usage:{input,cacheRead:0,cacheWrite:0,output:1,totalTokens:input+1}};
		f.rt.requestFinished(true,input,undefined,reply);
		f.add("assistant","reply",reply);
		f.add("user","go");
	}
	function clean() {
		f.rt.reduce([{kind:"message",ordinal:2}],"model",f.host);
		assert(f.rt.flush(f.host).ok);
	}
	return { f, route, notices, prepare, finish, clean, read:()=>f.rt.status(f.host).output };
}

test("limits track actual payloads; first after cleanup waits for Usage, falling after a fresh sample warrants inspection",t=>{
	const { f,notices,prepare,finish,clean,read } = setup(t,162120,83240);
	prepare(32768); finish(245386);
	clean();
	assert.equal(read().cleanup,"waiting");
	prepare(20088);
	assert.equal(read().cleanup,"waiting");
	assert.equal(notices.length,0);
	finish(162148);
	assert.equal(read().cleanup,"confirmed");
	assert.notEqual(read().signal,"mismatch","old cap belongs to the cleanup itself");
	prepare(19623);
	const now = read();
	assert.deepEqual(now.trend,[32768,20088,19623]);
	assert.equal(now.signal,"mismatch");
	assert.equal(now.implied,248281);
	assert.equal(now.reported,162148);
	assert.equal(notices.length,1);
	finish(162801);
	assert.equal(read().signal,"mismatch");
	f.reset();
	const path = journalPath(f.agentDir,"id"), before = inspectJournal(path);
	const status = f.rt.status(f.host);
	assert.equal(status.output.signal,"mismatch");
	assert.match(f.rt.info(f.host),/output budget.*19,623[\s\S]*248,281/);
	assert.match(contextSummary(status,f.cfg),/19,623/);
	assert.match(JSON.stringify(workbenchPanel(f.rt.config(f.host),status)),/19,623/);
	assert.doesNotMatch(JSON.stringify(status),/private/);
	assert.deepEqual(inspectJournal(path),before);
	prepare(18053); finish(164372);
	prepare(16); finish(164400,"length");
	for (let i=0; i<4; i++) {
		prepare(16);
		assert.equal(read().signal,"mismatch","a stuck floor keeps the visible diagnosis");
		finish(164430+i,"length");
	}
	prepare(32768); finish(164380);
	assert.equal(read().signal,"observed");
	assert.equal(read().implied,undefined);
});

test("a true capacity squeeze and the Codex floor are distinct from a frozen anchor; no pause or retry",t=>{
	const { f,prepare,finish,read,notices } = setup(t,266200);
	prepare(1310); finish(266631);
	prepare(394); finish(267963,"length");
	prepare(16); finish(265300,"length");
	assert.equal(read().signal,"capacity");
	assert.equal(read().implied,267888);
	assert.equal(read().floor,true);
	assert.match(f.rt.info(f.host),/at least 267,888/);
	assert(notices.some(([,text])=>text.includes("capacity")));
	assert.equal(f.rt.lastTransport(f.host).outcome,"sent");
	assert.equal(inspectJournal(journalPath(f.agentDir,"id")).filter(r=>r.type==="admission").length,6);
});

test("no diagnosis from small fixed caps, unspecified limits, a fitted retry or a different branch or endpoint",t=>{
	const {f,prepare,finish,read,clean,route,notices}=setup(t);
	prepare(512); finish(2000);
	clean();
	prepare(512); finish(1000);
	prepare(512); finish(1100);
	assert.equal(read().signal,"observed");
	prepare(16000,4096); finish(1200);
	assert.equal(read().signal,"fitted");
	assert.equal(read().implied,undefined);
	prepare(undefined); finish(1500);
	assert.equal(read().limit,undefined);
	assert.equal(notices.length,0);
	f.host.endpoint="other";
	assert.equal(read(),undefined);
	f.host.endpoint=route.baseUrl;
	f.entries.splice(5);
	f.add("assistant","different successor",{...route,timestamp:11,stopReason:"stop",usage:{input:1000,output:1}});
	f.reset();
	assert.equal(read(),undefined);
});

test("an upgrade can substantially shrink the next projection before any new Usage arrives",t=>{
	const {f,prepare,finish,notices,read}=setup(t,198000,67000);
	prepare(16); finish(265300,"length");
	f.entries[1].message.content = [{type:"text",text:"shortened during upgrade"}];
	prepare(2588);
	assert.equal(read().signal,"refresh");
	assert.equal(notices.length,0);
	finish(198120);
	assert.notEqual(read().signal,"capacity");
	prepare(32768);
	assert.equal(read().signal,"observed");
});

test("a new large input can account for the smaller cap even after a trustworthy cleanup", t=>{
	const {f,prepare,finish,clean,read,notices}=setup(t,162120,83240);
	prepare(32768); finish(245386);
	clean();
	prepare(20088); finish(162148);
	f.add("user"," more".repeat(42000));
	f.add("user"," data".repeat(42000));
	prepare(19623);
	const current=read();
	assert(current.projected > 240000);
	assert.equal(current.signal,"observed");
	assert.equal(notices.length,0);
});

test("a rejected or unconfirmed request cannot refresh cleanup usage", t=>{
	const {f,prepare,finish,read,clean}=setup(t);
	prepare(32768); finish(230000);
	clean();
	prepare(19000);
	f.rt.requestFinished(false,217000,{window:220000});
	assert.equal(read().cleanup,"waiting");
	assert.equal(read().reported,undefined);
	prepare(15000);
	f.rt.requestFinished(false);
	f.reset();
	assert.equal(read().cleanup,"waiting");
	assert.notEqual(read().signal,"mismatch");
});
