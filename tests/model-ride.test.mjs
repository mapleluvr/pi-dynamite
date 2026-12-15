import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture-session.mjs";
import { accountTokens } from "../src/accounting.ts";
import { writeConfig } from "../src/config.ts";
import { inspectJournal, journalPath } from "../src/journal.ts";

test("a larger input on another route is not billed to the preceding tool", () => {
	const assistant = (entryId, model, input) => ({ entryId, messages: [{
		role:"assistant", provider:"test", api:"openai-completions", model, usage: {input, cacheRead:0, cacheWrite:0},
	}] });
	const entries = [assistant("a","A",1000), {entryId:"tool",messages:[{role:"toolResult",content:"data"}]},
		assistant("b","B",100000), assistant("c","B",100020)];
	const counts = accountTokens({entries});
	assert.equal(counts.tokensByEntry.get("tool"),1);
	assert.equal(counts.newWorkTokens,20);
	assert.equal(counts.phaseResets,1);
});
test("unmetered turns on another model also interrupt the measured phase", () => {
	const entry = (entryId, model, input) => ({entryId, messages:[{role:"assistant", model,
		provider:"p", api:"openai-completions", usage:input && {input}}]});
	const counts = accountTokens({entries:[entry("a","A",500), entry("b","B"), entry("c","A",99000)]});
	assert.equal(counts.newWorkTokens,0);
	assert.equal(counts.measuredEntries,0);
});
test("opaque Completions signatures are never parsed as signed Responses items", t => {
	const f = fixture();
	t.after(() => f.rt.shutdown());
	const route = f.host.feedbackModel;
	writeConfig(f.agentDir,{...f.cfg, tokenProfiles:[{...route, trustUsage:true}]});
	f.add("user","Task");
	f.add("assistant","",{...route,usage:{output:100},content:[
		{type:"thinking",thinking:"",thinkingSignature:"opaque"},
		{type:"text",text:"ok"},
	]});
	f.add("user","Proceed");
	f.project();
	const body = {model:route.model,messages:[{role:"user",content:"Proceed"}]};
	assert.deepEqual(f.rt.admit(f.host,body,{...route,contextWindow:200000,maxTokens:4096}),body);
});
function scenario(t) {
	const f = fixture();
	t.after(() => f.rt.shutdown());
	const select = (model) => f.host.feedbackModel = { ...f.host.feedbackModel, model };
	select("gpt-4o");
	f.add("user", "Task");
	function step(id, text) {
		f.add("assistant", "", { ...f.host.feedbackModel, stopReason: "toolUse",
			content: [{ type:"toolCall", name:"read", arguments:{id}, id }] });
		f.add("toolResult", text, { toolName:"read", toolCallId:id });
	}
	step("readA", "SPENT " + "word ".repeat(1600));
	step("readB", "你好世界！".repeat(500));
	for (let i=0;i<4;i++) step("tail"+i, "ok");
	const records = () => inspectJournal(journalPath(f.agentDir,"id"));
	function send(body=f.project(), ok=true) {
		const route = f.host.feedbackModel;
		const messages = body.map(m => ({role:m.role,content:JSON.stringify(m.content)}));
		f.rt.admit(f.host, { model:route.model, messages }, {...route, contextWindow:200000,maxTokens:4096});
		f.rt.requestFinished(ok);
		return JSON.stringify(body);
	}
	function queue(ordinal=3) {
		assert.equal(f.rt.reduce([{kind:"message",ordinal}],"model",f.host).accepted.length, 1);
	}
	return { f, select, step, records, send, queue };
}

for (const [model, count] of [["gpt-4.1",1500],["gpt-4",3000]]) {
	test("first confirmed model switch rides below target, remeasures and stabilizes: "+model, t => {
		const {f,select,step,records,send,queue}=scenario(t);
		const first=send();
		assert.match(first,/text 1500 tok/);
		queue();
		assert.match(send(),/SPENT/);
		f.reset();
		select(model);
		// A stale reading from A must not manufacture urgency on B.
		f.host.usage=()=>({tokens:model==="gpt-4.1" ? 199990 : 1000, contextWindow:200000});
		const body=f.project();
		assert.doesNotMatch(JSON.stringify(body),/SPENT/);
		assert.match(JSON.stringify(body),new RegExp("text "+count+" tok"));
		// A real wire fault still leaves the ride staged for a later attempt.
		assert.throws(()=>f.rt.admit(f.host, {model,messages:[],previous_response_id:"remote"},
			{...f.host.feedbackModel,contextWindow:200000,maxTokens:4096}), /server-side history/);
		assert.equal(records().filter(r=>r.op==="apply").length,0);
		const switched=send();
		assert.equal(records().findLast(r=>r.type==="cursor").lastTrigger.policyReason,"ride");
		assert.equal(records().filter(r=>r.op==="apply").length,1);
		assert.equal(f.entries[2].message.content[0].text.startsWith("SPENT"),true);
		f.host.usage=()=>({tokens:1500,contextWindow:200000});
		f.reset();
		queue(5);
		step("again","ok");
		assert.equal(JSON.stringify(f.project().slice(0,-2)),switched);
		send();
		assert.equal(records().filter(r=>r.op==="apply").length,1);
	});
}
test("same-model tokenizer change preserves delivered bytes, remeasures new results and reads", t => {
	const {f,send,queue,step,records}=scenario(t);
	const first=send();
	const read=()=>f.rt.reader(f.host).expand({tag:5,tokenLimit:512});
	const original=read();
	queue();
	writeConfig(f.agentDir, {...f.cfg,tokenProfiles:[{...f.host.feedbackModel,encoding:"cl100k_base"}]});
	step("new","你好世界！".repeat(500));
	const next=f.project();
	assert.equal(JSON.stringify(next.slice(0,-2)),first);
	assert.match(JSON.stringify(next.at(-1)),/text 3000 tok/);
	assert.ok(read().nextOffset < original.nextOffset);
	assert.match(send(next),/SPENT/);
	assert.equal(records().filter(r=>r.op==="apply").length,0);
});
test("only a confirmed request on the current path earns a switch; prepared and unknown do not", t => {
	const {f,select,send,queue}=scenario(t);
	queue();
	assert.match(send(undefined,false),/SPENT/);
	select("gpt-4");
	assert.match(send(),/SPENT/);
	const prepared=f.project();
	select("gpt-4o");
	assert.throws(()=>send(prepared),/changed/i);
});
test("switch refreshes a prefix even with no queue; same-model provider changes keep accumulating", t => {
	const {f,select,send,queue}=scenario(t);
	send();
	select("gpt-4");
	assert.match(send(),/text 3000 tok/);
	queue();
	f.host.feedbackModel.provider="alias";
	assert.match(send(),/SPENT/);
	select("unmapped");
	assert.doesNotMatch(send(),/text 3000 tok/);
	assert.match(f.rt.info(f.host),/estimate \(unmapped ID\)/);
	assert.match(f.rt.info(f.host),/one context manager.*Pakka/i);
});
test("a switch never overrides protected tail or produces a ride on initial unmanaged history", t => {
	const {f,select,send,queue,records}=scenario(t);
	queue(13);
	select("gpt-4");
	send();
	select("gpt-4.1");
	send();
	assert.equal(records().filter(r=>r.op==="apply").length,0);
	assert.equal(f.rt.status(f.host).queue.count,1);
});
