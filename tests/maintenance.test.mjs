import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { fixture } from "./fixture-session.mjs";
import { readConfig, writeConfig } from "../src/config.ts";
import { workbenchPanel } from "../src/workbench.ts";
import { inspectJournal, journalPath } from "../src/journal.ts";

function session(t) {
	const f = fixture();
	t.after(() => { f.rt.shutdown(); rmSync(f.agentDir, { recursive: true, force: true }); });
	f.host.canCompress = f.host.canReduce = true;
	f.host.feedbackModel = { provider:"local", api:"openai-responses", model:"gpt-6.3-astra" };
	f.host.contextWindow = 272000;
	f.status = () => f.rt.status(f.host);
	f.page = id => workbenchPanel(readConfig(f.agentDir).config, f.status()).categories.find(c => c.id === id);
	f.call = (id, text, isError=false) => {
		f.add("assistant", "", { stopReason:"toolUse", content:[{ type:"toolCall", name:"read", id, arguments:{ path:id } }] });
		f.add("toolResult", text, { toolCallId:id, toolName:"read", isError });
	};
	f.queue = (...tags) => f.rt.reduce(tags.map(ordinal=>({kind:"message",ordinal})), "model", f.host);
	f.phase = tags => f.rt.compression({id:tags, tags, replacementText:"A concise summary: " + tags}, f.host);
	f.pressure = (options={}) => {
		const current = f.status().occupancy.tokens;
		writeConfig(f.agentDir, { ...f.cfg,threshold:{mode:"tokens",tokens:Math.ceil(current * 1.03)}, ...options });
	};
	return f;
}

test("the remaining inventory prices the actual ready projection once, including markers, prior summaries and tail", t => {
	const f = session(t);
	f.add("user", "user instructions");
	f.call("first","material ".repeat(600));
	f.add("assistant","conclusions ".repeat(500));
	f.call("second","more data ".repeat(500));
	f.add("user","keep this");
	f.call("live","protected material");
	f.queue(2,3,6,9);
	f.phase("#4");
	const before = inspectJournal(journalPath(f.agentDir,"id"));
	const status = f.status(), { remaining } = status;
	assert.equal(remaining.tokens,status.changes.preview);
	assert(remaining.tokens < status.occupancy.tokens);
	assert(remaining.parts.summaries > 0 && remaining.parts.records > 0);
	assert(remaining.parts.protected > 0 && remaining.parts.users > 0 && remaining.parts.work > 0);
	assert.equal(Object.values(remaining.parts).reduce((n,x)=>n+x,0) + status.meter.fixed + remaining.adjustment,remaining.tokens);
	assert(f.page("changes").rows.some(row=>row.id==="remaining-records"));
	assert.match(f.rt.info(f.host),/remaining.*summaries.*records/i);
	assert.deepEqual(inspectJournal(journalPath(f.agentDir,"id")),before);
	assert(f.rt.flush(f.host,status.changes.key).ok);
	f.reset();
	assert.deepEqual(f.status().remaining,remaining);
});

test("the fixed split follows the bound wire including additional tools, without disclosing the schemas", t => {
	const f = session(t);
	f.add("user","hello");
	const route = { ...f.host.feedbackModel, contextWindow:272000, maxTokens:64000 };
	const tools = [{type:"function",name:"private_tool",description:"internal schema"}];
	const payload = {model:route.model, instructions:"system rules",tools,
		input:[{role:"user",content:"hello"},{type:"additional_tools",tools}]};
	f.project();
	f.rt.admit(f.host,payload,route);
	const reply = {...f.host.feedbackModel,role:"assistant",stopReason:"stop",content:[{type:"text",text:"ok"}],
		usage:{input:80,cacheRead:0,cacheWrite:0,output:1,totalTokens:81}};
	f.rt.requestFinished(true,80,undefined,reply);
	f.add("assistant","ok",reply);
	f.reset();
	const { meter, remaining } = f.status();
	assert(meter.toolTokens > 0 && meter.toolTokens < meter.fixed);
	assert.equal(meter.toolBasis,"wire");
	assert.equal(meter.toolTokens,2*f.rt.sizing.count(JSON.stringify(tools)));
	assert(remaining.adjustment !== 0);
	assert.equal(Object.values(remaining.parts).reduce((n,x)=>n+x,0) + meter.fixed + remaining.adjustment,remaining.tokens);
	assert(f.page("context").rows.some(row=>row.id==="declarations"));
	assert.doesNotMatch(JSON.stringify(f.status()),/private_tool|internal schema/);
	f.host.endpoint="other";
	assert.equal(f.status().meter.toolTokens,undefined);
});

test("before a matching receipt, the host loadout splits the same combined estimate without leaking schema text", t=>{
	const f = session(t);
	f.add("user","one");
	const tools = [{name:"sample",description:"sensitive local tool"}];
	f.host.feedbackScope = JSON.stringify(["instructions",["sample"],tools]);
	f.host.toolDeclarations = tools;
	const s = f.status();
	assert.equal(s.meter.toolBasis,"loadout");
	assert(s.meter.toolTokens>0 && s.meter.toolTokens<s.meter.fixed);
	assert.doesNotMatch(JSON.stringify(s),/sensitive local tool/);
});

test("under pressure a fresh receipt offers a real older phase; users survive, cold reads and repeated views do not reissue it", t => {
	const f = session(t);
	f.add("user","keep this constraint");
	f.call("source","data ".repeat(2600));
	f.add("assistant","done ".repeat(1200));
	f.add("user","next phase");
	f.call("current","next");
	f.pressure();
	f.project();
	f.call("more","ordinary result");
	const status = f.status();
	const [candidate] = status.phases;
	assert.equal(candidate.tags,"#2-4");
	assert(candidate.tokens > 3000 && candidate.tokens < status.remaining.tokens);
	assert(f.page("changes").rows.some(row=>row.currentValue.includes(candidate.tags)));
	const text = () => JSON.stringify(f.project().at(-1));
	assert.match(text(),/phase review.*ctx_compress.*#2-4.*\[review /,"lead with phase options when preparing a major cleanup");
	f.rt.requestPrepared(f.host);
	f.reset();
	assert.match(text(),/ctx_compress.*#2-4/);
	f.call("later","another");
	assert.doesNotMatch(text(),/ctx_compress.*#2-4/);
	assert.equal(f.phase(candidate.tags).state,"queued");
	assert(!f.status().phases.some(x=>x.tags===candidate.tags));
	assert(f.rt.flush(f.host).ok);
	assert.match(JSON.stringify(f.project()),/keep this constraint.*A concise summary.*next phase/);
});

test("two settled summaries can be reviewed together; a pending pair or protected source is never suggested", t => {
	const f = session(t);
	f.add("user","first");
	f.call("a","old");
	f.add("user","correction");
	f.call("b","old");
	f.add("user","current");
	f.call("pair","needs editing");
	f.call("recent","present");
	f.call("new","latest");
	for(const tags of ["#2-3","#5-6"])f.rt.compression({id:tags,tags,replacementText:"stage ".repeat(1200)},f.host);
	assert(f.rt.flush(f.host).ok);
	f.rt.pairChange({ id:"edit",edits:[{resultTag:9,mode:"patch",changes:[{key:"/call/path",value:"b"}]}] },f.host);
	f.pressure();
	const rows = f.status().phases;
	assert.equal(rows.length,1);
	assert.equal(rows[0].summaries,2);
	assert.equal(rows[0].tags,"#2-6");
	assert.equal(f.phase(rows[0].tags).coverage.preservedUsers,1);
});

test("a phase spanning a correction stays intact alongside earlier work even without reduction candidates", t => {
	const f = session(t);
	f.add("user", "keep this constraint");
	f.add("assistant", "preamble");
	f.add("assistant", "older work");
	f.add("user", "correction");
	f.add("assistant", "newer work");
	f.add("user", "today");
	f.call("live", "recent");
	f.call("last", "current");
	f.rt.compression({id:"stage", tags:"#3-5", replacementText:"material ".repeat(2700)}, f.host);
	assert(f.rt.flush(f.host).ok);
	f.pressure({showTokenHints:false});
	f.project();
	f.call("more", "fresh");
	const [choice] = f.status().phases;
	assert.equal(choice?.tags,"#2-5");
	const tip = JSON.stringify(f.project().at(-1));
	assert.match(tip,/phase review.*#2-5/);
	assert.doesNotMatch(tip,/after ready ~|material ~|tok\]/);
	assert.equal(f.phase(choice.tags).coverage.preservedUsers,1);
});

test("phase advice follows review settings and tool availability and never offers a user-only span", t => {
	const f = session(t);
	f.add("user","private ".repeat(2600));
	f.add("user","now");
	f.call("last","result");
	f.pressure();
	assert.deepEqual(f.status().phases,[]);
	f.add("assistant","stage ".repeat(2800));
	f.add("user","after");
	f.call("end","result");
	f.pressure();
	assert(f.status().phases.length);
	f.host.canCompress = false;
	assert.deepEqual(f.status().phases,[]);
	f.host.canCompress = true;
	f.pressure({reviewTools:false});
	assert.deepEqual(f.status().phases,[]);
});

test("phase review stays intact across a summary that preserves an intervening custom message", t => {
	const f = session(t);
	f.add("user", "goal");
	f.add("assistant", "preamble");
	f.call("a", "old-a");
	f.add("custom", "From Lead: keep this rule", { customType: "intercom_message", display: true });
	f.call("b", "old-b");
	f.add("user", "next");
	f.call("live", "recent");
	f.call("last", "current");
	f.rt.compression({ id: "s1", tags: "#3-4", replacementText: "stage one" }, f.host);
	f.rt.compression({ id: "s2", tags: "#6-7", replacementText: "stage two" }, f.host);
	assert(f.rt.flush(f.host).ok);
	const merged = f.rt.compression({ id: "m12", tags: "Compaction:1,Compaction:2", replacementText: "merged ".repeat(2600) }, f.host);
	assert.equal(merged.coverage.preservedUsers, 0);
	assert.equal(merged.coverage.preservedCustom, 1);
	assert(f.rt.flush(f.host).ok);
	f.pressure();
	f.project();
	f.call("more", "fresh");
	const [choice] = f.status().phases;
	assert.equal(choice?.tags, "#2-7");
	assert.equal(f.phase(choice.tags).state, "queued");
});
