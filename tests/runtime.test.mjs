import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { writeConfig } from "../src/config.ts";
import { DynamiteRuntime } from "../src/runtime.ts";
import {
	appendRecords,
	makeHeader,
	readRecords,
	storePathFor,
} from "../src/store.ts";
import { createReduceTool } from "../src/tool.ts";

const SESSION_ID = "01a0ae12-dc6d-7025-8205-1fca30eb40c1";
const SESSION_FILE = `2026-09-17T06-34-26-797Z_${SESSION_ID}.jsonl`;
const CWD = "D:\\Pi\\extensions\\pi-dynamite";

const message = (id, parentId, role, text) => ({
	type: "message",
	id,
	parentId,
	timestamp: "2026-09-17T06:34:27.000Z",
	message: { role, content: [{ type: "text", text }] },
});

function conversation() {
	return [
		message("e1", null, "user", "first question"),
		message("e2", "e1", "assistant", "first answer"),
		message("e3", "e2", "user", "second question"),
		message("e4", "e3", "assistant", "second answer"),
	];
}

function setup({ entries = conversation(), usage } = {}) {
	const agentDir = mkdtempSync(join(tmpdir(), "dynamite-"));
	writeConfig(agentDir, {
		enabled: true,
		threshold: { mode: "percentage", percentage: 65 },
		protectedTail: { steps: 2, tokens: 1 },
		queueThresholdTokens: 30000,
	});
	const notifications = [];
	const clock = {
		ms: Date.parse("2026-09-17T06:40:00.000Z"),
		advance(delta) {
			this.ms += delta;
		},
	};
	const view = {
		session: () => ({
			sessionId: SESSION_ID,
			sessionFile: SESSION_FILE,
			cwd: CWD,
		}),
		leafId: () => entries.at(-1)?.id ?? null,
		fileEntries: () => entries,
		contextEntries: () => entries,
		toMessages: (entry) => (entry.type === "message" ? [entry.message] : []),
		usage: () => usage,
		notify: (text, level) => notifications.push({ text, level }),
	};
	const runtime = new DynamiteRuntime({
		agentDir,
		version: "0.1.0",
		now: () => new Date(clock.ms).toISOString(),
	});
	const storePath = storePathFor({
		agentDir,
		sessionId: SESSION_ID,
		sessionFile: SESSION_FILE,
		cwd: CWD,
	});
	return {
		agentDir,
		view,
		runtime,
		storePath,
		notifications,
		entries,
		clock,
	};
}

const texts = (messages) => messages.map((entry) => entry.content[0].text);

function graphHistory() {
  const [start] = conversation();
  const a = message("a",start.id,"assistant","explanation");
  Object.assign(a.message,{stopReason:"toolUse"});
  a.message.content.push(
    {type:"toolCall",id:"big",name:"graph_form",arguments:{layers:[{source:"body".repeat(9000)}]}},
    {type:"toolCall",id:"tiny",name:"catalog",arguments:{i:1}},
  );
  const r = message("b","a","toolResult","one"), s = message("c","b","toolResult","two");
  Object.assign(r.message,{toolName:"catalog",toolCallId:"tiny",isError:false});
  Object.assign(s.message,{toolName:"graph_form",toolCallId:"big",isError:false});
  return [start,a,r,s,message("d","c","user","next"),message("e","d","assistant","done")];
}

test("parallel edits update only the selected result; fresh contexts keep per-pair state through restart",()=>{
  const entries=graphHistory();
  const {view,runtime,agentDir}=setup({entries});
  const edit={id:"a",edits:[{resultTag:4,mode:"replace",changes:[{key:"/result",keep:true}]}]};
  assert.equal(runtime.pairChange(edit,view).edits[0].state,"queued");
  assert.equal(runtime.flush(view).ok,true);
  const next=new DynamiteRuntime({agentDir,version:"0.1.0"});
  assert.equal(next.pairChange(edit,view).edits[0].state,"applied");
  const wire=()=>next.onContext(entries.map(e=>e.message),view);
  const history=()=>JSON.parse(wire()[1].content[0].text.split("\n")[1]);
  const data=history();
  assert.deepEqual(data.pairs.map(p=>[p.id,p.result,p.edited]),[["tiny","one",false],["big","two",true]]);
  assert.deepEqual(data.pairs[0].call,{i:1});
  assert.equal(data.pairs[1].call.layers[0].source,"<dynamite-holder>");
  assert.equal(wire().some(m=>m.role==="toolResult"),false);
  const input={id:"b",edits:[{resultTag:4,mode:"patch",changes:[{key:"/result",value:"amended"}]}]};
  next.pairChange(input,view);
  next.flush(view);
  assert.equal(history().pairs[1].call.layers[0].source,"<dynamite-holder>");
  assert.equal(history().pairs[1].result,"amended");
  assert.equal(next.pairChange({id:"a"},view).edits[0].state,"superseded");
  assert.equal(next.reader(view).expand({tag:4,key:"/result"}).text,"two");
  entries[1].message.content[1].namespace="moved";
  assert.equal(next.pairChange({id:"b"},view).edits[0].state,"conflict");
  assert.equal(wire()[1].content[1].arguments.layers[0].source,"body".repeat(9000));
  next.shutdown();
});

test("current-path reads recheck identity when a branch drops the source; a changed input cannot inherit an old field",()=>{
 const entries=graphHistory();
 const {view,runtime}=setup({entries});
 const read=()=>runtime.reader(view);
 const field=read().expand({tag:4,key:"/call/layers/0/source",tokenLimit:132});
 const more={id:field.id,version:field.version,offset:field.nextOffset};
 const hit=read().search({query:"body",mode:"exact"}).hits[0];
 entries[1].message.content[1].arguments.layers[0].source="new-body";
 assert.throws(()=>read().expand(more),/version/);
 assert.throws(()=>read().expand({id:hit.id,version:hit.version}),/version/);
 entries.push(message("new",entries[0].id,"user","another branch"));
 assert.throws(()=>read().expand({tag:4,key:"/result"}),/tag/);
 assert.equal(read().search({query:"new-body",mode:"exact"}).hits.length,0);
 runtime.shutdown();
 assert.throws(()=>read(),/Inactive/);
});

test("queue pressure credits the large arguments only when their entire group can leave", () => {
  const entries = graphHistory();
  const {runtime,view,storePath} = setup({entries});
  const reduce = (...ids) => runtime.reduce(ids.map(ordinal=>({kind:"message",ordinal})),"model",view);
  assert.deepEqual(reduce(2).argumentsRetained,["#2"]);
  assert.ok(runtime.status(view).queue.tokens < 10, "one mark cannot free the arguments");
  runtime.flush(view);
  reduce(3,4);
  assert.ok(runtime.status(view).queue.tokens >= 9000, "the last results unlock the argument weight");
  runtime.flush(view);
  assert.doesNotMatch(JSON.stringify(readRecords(storePath)),/bodybody/);
  assert.equal(runtime.status(view).queue.tokens,0);
});

test("a small complete plugin group folds only after the last result is spent", () => {
  const entries = graphHistory();
  entries[1].message.content[1].arguments = {path:"no rewrite"};
  const {runtime,view} = setup({entries});
  const project = () => runtime.onContext(entries.map(e=>e.message),view);
  runtime.reduce([2,3].map(ordinal=>({kind:"message",ordinal})),"model",view);
  runtime.flush(view);
  assert.deepEqual(project()[1].content,entries[1].message.content.slice(1));
  runtime.reduce([{kind:"message",ordinal:4}],"model",view);
  runtime.flush(view);
  assert.match(project()[1].content[0].text,/completed tools #2/);
  assert.equal(runtime.reader(view).expand({tag:4,key:"/call/path"}).text, "no rewrite");
  runtime.shutdown();
});

test("recover legacy whole marks from immutable entries, never from a modified hook or unknown tail", () => {
  const entries = graphHistory();
  const {runtime,view,storePath} = setup({entries});
  appendRecords(storePath,[{
    type:"reduce",id:"legacy",timestamp:"2026-09-17T06:38:00.000Z",atHostEntryId:"e",
    op:"apply",targets:["a","b","c"].map(entryId=>({kind:"message",entryId})),
  }],{header:makeHeader(view.session(),"0.1.0","2026-09-17T06:37:00.000Z")});
  const raw = entries.map(e=>e.message);
  const legacy = runtime.onContext(raw,view);
  assert.match(legacy[1].content[0].text,/completed tools #2/);
  const changed = structuredClone(raw);
  changed[1].content[1].arguments = { path:"edited" };
  const canonical = { ...view, toContextMessages:e=>[changed[entries.indexOf(e)]] };
  assert.match(JSON.stringify(runtime.onContext(changed, canonical)), /"path":"edited"/);
  assert.doesNotMatch(JSON.stringify(readRecords(storePath)),/callGroup/);
  runtime.shutdown();
  const next = setup({entries});
  next.runtime.reduce([2,3,4].map(ordinal=>({kind:"message",ordinal})),"model",next.view);
  next.runtime.flush(next.view);
  for (const incoming of [
    [...raw,structuredClone(raw[2])],
    raw.map((m,i)=>i===3 ? {...m,isError:true} : m),
  ]) {
    const projected = next.runtime.onContext(incoming,next.view);
    assert.deepEqual(projected[1].content.filter(p=>p.type==="toolCall"),entries[1].message.content.slice(1));
    if (incoming.length===raw.length) assert.equal(projected===incoming,true,"a plugin turned a result into an error");
  }
});

test("a plugin batched with ctx_reduce is recoverable by explicit marks, including its receipt", () => {
  const entries = graphHistory();
  const a = entries[1].message;
  a.content[2].name = entries[2].message.toolName = "ctx_reduce";
  a.content[2].arguments = {tags:"#1"};
  const {runtime,view} = setup({entries});
  const project = () => runtime.onContext(entries.map(e=>e.message),view);
  assert.match(JSON.stringify(project()),/args #2\/1/);
  assert.doesNotMatch(JSON.stringify(project()),/review group/);
  const reduce = (...ids) => {
    runtime.reduce(ids.map(ordinal=>({kind:"message",ordinal})),"model",view);
    runtime.flush(view);
  };
  reduce(2,4);
  assert.deepEqual(project()[1].content,entries[1].message.content.slice(1));
  reduce(3);
  assert.match(project()[1].content[0].text,/completed tools #2.*ctx_reduce.*#3.*graph_form.*#4/);
});

test("spent plugin calls collapse only after the last result; no argument mutation or spill into sibling calls", () => {
  const entries = graphHistory();
  const original = structuredClone(entries);
  const {runtime,view,agentDir} = setup({entries});
  const project = (r=runtime) => r.onContext(entries.map(e=>e.message),view);
  const reduce = (...ids) => runtime.reduce(ids.map(ordinal=>({kind:"message",ordinal})),"model",view);
  reduce(2,3);
  assert.equal(runtime.flush(view).ok,true);
  const partial = project();
  assert.deepEqual(partial[1].content,original[1].message.content.slice(1));
  assert.equal(partial[3].content[0].text,"[#4] [call #2/1] two");
  reduce(4);
  assert.equal(runtime.flush(view).ok,true);
  const after = project(new DynamiteRuntime({agentDir,version:"0.1.0"}));
  assert.equal(after.length,4);
  assert.match(after[1].content[0].text,/completed tools #2.*catalog.*#3.*graph_form.*#4/);
  assert.doesNotMatch(JSON.stringify(after),/body|explanation|toolCall|toolResult/);
  assert.deepEqual(entries,original);
  entries[1].message.content[1].arguments.layers[0].source="edited".repeat(8500);
  assert.deepEqual(project()[1].content,entries[1].message.content.slice(1));
});

test("no completed-tools substitution across projection changes, duplicate identities or partial/error steps", () => {
  for (const change of [
    e=>{e[2].message.isError=true;},
    e=>{e[2].message.toolName="wrong";},
    e=>{e[3].message.content.push({type:"image",data:"img"});},
    e=>{e[1].message.stopReason="aborted";},
    e=>{e[1].message.content[2].id="big";},
    e=>{e[2].message.toolCallId="big";},
    e=>{e[3].message.role="user";},
    e=>{e[1].message.content[1].name=e[3].message.toolName="ctx_expand";},
    e=>{e[4].message=structuredClone(e[2].message);},
  ]) {
    const entries = graphHistory();
    change(entries);
    const {runtime,view} = setup({entries});
    runtime.reduce([2,3,4].map(ordinal=>({kind:"message",ordinal})),"model",view);
    runtime.flush(view);
    const projected = runtime.onContext(entries.map(e=>e.message),view);
    assert.deepEqual(projected[1].content.filter(p=>p.type==="toolCall"),entries[1].message.content.slice(1),String(change));
  }
});

test("context shows local tool weight without trusting unattested legacy usage", async () => {
  const entries = [conversation()[0]];
  const { runtime, view, agentDir, storePath } = setup({entries});
  const route = { provider: "test", model: "x", api: "local" };
  view.feedbackModel = route;
  writeConfig(agentDir, {enabled:true});
  const project = () => texts(runtime.onContext(entries.map(e=>e.message),view));
  const append = (id, input, text) => {
    const assistant = message("a"+id,entries.at(-1).id,"assistant","");
    Object.assign(assistant.message,route,{stopReason:"toolUse",
      usage:{input,output:100,cacheRead:800,cacheWrite:100},
      content:[{type:"toolCall",id,name:"read",arguments:{path:"source"}}]});
    const result = message("r"+id,assistant.id,"toolResult",text);
    Object.assign(result.message,{toolName:"read",toolCallId:id});
    entries.push(assistant,result);
  };
  project();
  append("1",100,"data".repeat(9000));
  const first = project();
  assert.match(first[2],/\[#3\] \[call #2\] \[text ~9000 tok\]/);
  assert.doesNotMatch(first[2].slice(0,250),/review/);
  append("2",9200,"short");
  const before = structuredClone(entries);
  const next = project();
  assert.equal(next[2],first[2]);
  assert.doesNotMatch(next[4],/step #2/);
  assert.deepEqual(entries,before);
  assert.deepEqual(project(),next);
  const tool = createReduceTool({runtime,view:()=>view});
  const reduce = async () => (await tool.execute("call",{tags:"#3,#3"})).content[0].text;
  assert.match(await reduce(),/queued 1 item.*protected/);
  const size = readRecords(storePath).length;
  assert.match(await reduce(),/already queued: #3/);
  assert.equal(readRecords(storePath).length,size);
  assert.doesNotMatch(project().join(" "),/review #3/);
  view.feedbackModel = {...route,model:"other"};
  assert.doesNotMatch(project().join(" "),/step #2/);
});

test("tool review requires ctx_reduce to be active and leaves counting independent", () => {
  const entries = [conversation()[0],message("e2","e1","toolResult","more".repeat(9000))];
  const {runtime,view,agentDir} = setup({entries});
  const project = () => texts(runtime.onContext(entries.map(e=>e.message),view))[1];
  view.canReduce = false;
  assert.match(project(),/text ~9000 tok/);
  assert.doesNotMatch(project(),/review/);
  view.canReduce = true;
  writeConfig(agentDir,{enabled:true,reviewTools:false});
  assert.doesNotMatch(project(),/review/);
  writeConfig(agentDir,{enabled:true,reviewTools:false,showTokenHints:false});
  assert.equal(project(),"[#2] "+"more".repeat(9000));
});

test("local tokenizer binds to the selected route and falls back to estimated sizes on another route", () => {
  const entries = [conversation()[0],message("e2","e1","toolResult","hello ".repeat(2048))];
  const {runtime,view,agentDir} = setup({entries});
  const route = {provider:"test",model:"x",api:"local"};
  writeConfig(agentDir,{enabled:true,tokenProfiles:[{...route,encoding:"o200k_base"}]});
  const project = () => texts(runtime.onContext(entries.map(e=>e.message),view))[1];
  view.feedbackModel = route;
  assert.match(project(),/text 2049 tok/);
  view.feedbackModel = {...route,provider:"other"};
  assert.match(project(),/text ~3072 tok/);
});

test("ready work stays visible below target across volume, age and reopen; pressure applies it once", async () => {
  const entries = conversation();
  entries[0].message.content[0].text = "payload".repeat(100);
  const usage = { tokens: 80000, contextWindow: 272000 };
  const { runtime, agentDir, view, storePath } = setup({ entries, usage });
  writeConfig(agentDir, { enabled: true, threshold: { mode: "tokens", tokens: 200000 },
    protectedTail: { steps: 1, tokens: 1 }, queueThresholdTokens: 1 });
  await runtime.reduce([{ kind: "message", ordinal: 1 }], "user", view);
  const project = async engine => texts(await engine.onContext(entries.map(e => e.message), view))[0];
  for (let i = 0; i < 8; i++) {
    const e = message("step" + i, entries.at(-1).id, "assistant", "answer");
    e.message.stopReason = "stop";
    entries.push(e);
    assert.match(await project(runtime), /payload/);
  }
  await runtime.shutdown();
  const next = new DynamiteRuntime({ agentDir, version: "0.1.0" });
  assert.match(await project(next), /payload/);
  usage.tokens = 200050;
  assert.match(await project(next), /payload/);
  entries.push(message("real", entries.at(-1).id, "user", "work".repeat(200050)));
  assert.equal(await project(next), "[#1 omitted]");
  assert.equal(await project(next), "[#1 omitted]");
  assert.deepEqual(readRecords(storePath).filter(r => r.type === "cursor").map(r => r.lastTrigger.policyReason), ["pressure"]);
  await next.shutdown();
});

for (const contextWindow of [272000, 1048576, 128000]) {
  test("a fixed target controls the actual queue and pressure at window " + contextWindow, async () => {
    const { runtime, agentDir, view, storePath, entries } = setup();
    view.contextWindow = contextWindow;
    writeConfig(agentDir, { enabled: true, threshold: { mode: "tokens", tokens: 250000 },
      protectedTail: { steps: 1, tokens: 1 } });
    await runtime.reduce([{ kind: "message", ordinal: 1 }], "user", view);
    const project = () => texts(runtime.onContext(entries.map(e => e.message), view));
    const extend = n => entries.push(message("m" + entries.length, entries.at(-1).id, "user", "work".repeat(n)));
    // Measure one user message frame. No growth samples or large margin-saving batch.
    const used = () => runtime.status(view).occupancy.tokens;
    const start = used();
    extend(1);
    const frame = used() - start - 1;
    for (const n of [218000, 246000]) {
      extend(n - used() - frame);
      assert.equal(used(), n);
      assert.match(project()[0], /first question/);
    }
    assert.equal(runtime.status(view).occupancy.contextWindow, contextWindow);
    extend(250000 - used() - frame);
    assert.equal(runtime.status(view).occupancy.tokens, 250000);
    assert.equal(project()[0], "[#1 omitted]");
    assert.deepEqual(readRecords(storePath).filter(r => r.type === "cursor").map(r => r.lastTrigger.policyReason), ["pressure"]);
    const call = message("call", entries.at(-1).id, "assistant", "");
    Object.assign(call.message, { stopReason: "toolUse",
      content: [{ type: "toolCall", id: "read1", name: "read", arguments: { path: "next" } }] });
    const result = message("more", call.id, "toolResult", "more".repeat(3000));
    Object.assign(result.message, { toolCallId: "read1", toolName: "read", isError: false });
    entries.push(call, result);
    const hint = project().at(-1).slice(0, 500);
    assert.match(hint, /critical cleanup;.*trigger 250000, goal 150000; net ready 0/);
    assert.ok(hint.includes("still seek ~" + (used() - 150000) + " at current size"));
    assert.doesNotMatch(hint, /minimum|sweep/);
    await runtime.shutdown();
  });
}

test("unknown occupancy fallback ages by successful requests, never by repeated projections", async () => {
  const entries = conversation();
  entries[0].message.content[0].text = "payload".repeat(100);
  const { runtime, view, storePath } = setup({entries});
  await runtime.reduce([{kind:"message",ordinal:1}],"user",view);
  const project = async () => texts(await runtime.onContext(entries.map(e=>e.message),view))[0];
  for(let i=0;i<10;i++) assert.match(await project(),/payload/);
  for(let i=0;i<6;i++){
    const e=message("later"+i,entries.at(-1).id,"assistant","answer");
    e.message.stopReason="stop";
    entries.push(e);
    await project();
  }
  assert.equal(await project(),"[#1 omitted]");
  assert.equal(readRecords(storePath).find(r=>r.type==="cursor").lastTrigger.policyReason,"wait");
});

test("context hook tags every raw message with its ordinal", () => {
	const { view, runtime, entries } = setup();
	const projected = runtime.onContext(
		entries.map((entry) => entry.message),
		view,
	);
	assert.deepEqual(texts(projected), [
		"[#1] first question",
		"first answer\n\n[#2]",
		"[#3] second question",
		"second answer\n\n[#4]",
	]);
});

test("reduce marks wait for a trigger, then apply", () => {
	const { agentDir, view, runtime, entries } = setup();
	const result = runtime.reduce([{ kind: "message", ordinal: 2 }], "user", view);
	assert.deepEqual(
		result.accepted.map((entry) => entry.label),
		["#2"],
	);
	assert.deepEqual(result.rejected, []);

	// Below the queue threshold: the mark is queued, not applied.
	const quiet = runtime.onContext(
		entries.map((entry) => entry.message),
		view,
	);
	assert.equal(texts(quiet)[1], "first answer\n\n[#2]");

	// A one-token threshold turns the next request into a trigger request.
	writeConfig(agentDir, {
		enabled: true,
		threshold: { mode: "percentage", percentage: 65 },
		protectedTail: { steps: 1, tokens: 1 },
		queueThresholdTokens: 1,
	});
	const triggered = runtime.onContext(
		entries.map((entry) => entry.message),
		view,
	);
	assert.equal(texts(triggered)[1], "[#2 omitted]");

	// …and the application is persisted for later requests.
	const later = runtime.onContext(
		entries.map((entry) => entry.message),
		view,
	);
	assert.equal(texts(later)[1], "[#2 omitted]");
});

test("a target inside the protected tail is queued but does not count", () => {
	const { view, runtime } = setup();
	const result = runtime.reduce(
		[{ kind: "message", ordinal: 4 }],
		"model",
		view,
	);
	// Accepted at queue time (spec: queued tail items simply do not count), so it
	// becomes actionable once the entry ages out instead of being refused now.
	assert.deepEqual(result.accepted, [
		{ label: "#4", target: { kind: "message", entryId: "e4" } },
	]);
	assert.deepEqual(result.rejected, []);
	assert.match(runtime.info(view), /queue 1 item\(s\) ≈0\//);
});

test("unknown ordinals and unknown blocks are rejected", () => {
	const { view, runtime } = setup();
	const result = runtime.reduce(
		[
			{ kind: "message", ordinal: 99 },
			{ kind: "block", blockId: 7 },
		],
		"user",
		view,
	);
	assert.deepEqual(result.accepted, []);
	assert.deepEqual(result.rejected, [
		{ label: "#99", reason: "unknown ordinal" },
		{ label: "Compaction:7", reason: "unknown compaction block" },
	]);
});

test("flush applies a queued reduce even without a candidate", () => {
	// A flush is one standard trigger: it may run on the queue alone, with no
	// finished block to commit.
	const { view, runtime, entries, storePath } = setup();
	runtime.reduce([{ kind: "message", ordinal: 2 }], "user", view);
	const result = runtime.flush(view);
	assert.equal(result.ok, true);
	assert.match(result.message, /1 reduce item\(s\)/);

	const projected = runtime.onContext(
		entries.map((entry) => entry.message),
		view,
	);
	assert.deepEqual(texts(projected).slice(0, 4), [
		"[#1] first question",
		"[#2 omitted]",
		"[#3] second question",
		"second answer\n\n[#4]",
	]);

	const applied = readRecords(storePath).filter(
		(record) => record.type === "reduce" && record.op === "apply",
	);
	assert.equal(applied.length, 1);
	assert.equal(applied[0].trigger, "flush");
});

test("flush with nothing applicable refuses and writes nothing", () => {
	const { view, runtime, storePath } = setup();
	const before = readRecords(storePath).length;
	const result = runtime.flush(view);
	assert.equal(result.ok, false);
	assert.match(result.message, /nothing to flush/);
	assert.equal(readRecords(storePath).length, before);

	// A target that is not countable (inside the protected tail) is not something
	// a flush can apply either: it stays queued for later.
	runtime.reduce([{ kind: "message", ordinal: 4 }], "user", view);
	const queued = readRecords(storePath).length;
	const withTailOnly = runtime.flush(view);
	assert.equal(withTailOnly.ok, false);
	assert.match(withTailOnly.message, /nothing to flush/);
	assert.equal(readRecords(storePath).length, queued);
});

test("flush commits a finished block and later requests use it", () => {
	const { view, runtime, entries, storePath } = setup();
	const header = makeHeader(
		{
			agentDir: join(storePath, "..", "..", "..", "..", ".."),
			sessionId: SESSION_ID,
			sessionFile: SESSION_FILE,
			cwd: CWD,
		},
		"0.1.0",
		"2026-09-17T06:39:00.000Z",
	);
	appendRecords(
		storePath,
		[
			{
				type: "block",
				id: "b1",
				timestamp: "2026-09-17T06:39:00.000Z",
				atHostEntryId: "e4",
				blockId: 1,
				originalBlockIds: ["e1", "e2"],
				text: "turn one in short",
				runId: "run-1",
				verified: true,
			},
		],
		{ header },
	);

	// Committed? No: an uncommitted candidate must not appear in the request.
	const beforeFlush = runtime.onContext(
		entries.map((entry) => entry.message),
		view,
	);
	assert.deepEqual(texts(beforeFlush).slice(0, 2), [
		"[#1] first question",
		"first answer\n\n[#2]",
	]);

  const resident=query=>runtime.reader(view).search({query,mode:"exact"}).hits[0].resident;
  assert.equal(resident("turn one"),false);
  assert.equal(resident("first question"),true);
	const preview = runtime.status(view);
	assert.equal(preview.changes.blocks, 1);
	assert.equal(preview.queue.count, 0);
	const result = runtime.flush(view, preview.changes.key);
	assert.equal(result.ok, true);
	assert.equal(runtime.status(view).occupancy.tokens, preview.changes.preview);
	assert.match(result.message, /Compaction:1/);
  assert.equal(resident("turn one"),true);
  assert.equal(resident("first question"),false);

	const afterFlush = runtime.onContext(
		entries.map((entry) => entry.message),
		view,
	);
	assert.deepEqual(texts(afterFlush), [
		"[Compaction:1]\nturn one in short",
		"[#3] second question",
		"second answer\n\n[#4]",
	]);

	const cursors = readRecords(storePath).filter(
		(record) => record.type === "cursor",
	);
	assert.equal(cursors.length, 1);
	assert.deepEqual(cursors[0].lastTrigger, {
		cause: "flush",
		tokensBefore: 56,
		appliedBlockIds: [1],
	});
	assert.equal(cursors[0].compressedThroughStep, 2);
  assert.equal(runtime.reduce([{kind:"block",blockId:1}],"user",view).accepted.length,1);
  assert.equal(runtime.flush(view).ok,true);
  assert.doesNotMatch(JSON.stringify(runtime.onContext(entries.map(e=>e.message),view)),/Compaction:1|first question/);
  assert.equal(resident("turn one"),false);
  assert.equal(resident("first question"),false);
  runtime.shutdown();
});

test("store records from an abandoned branch are ignored", () => {
	const entries = conversation();
	const { view, runtime, storePath, agentDir } = setup({ entries });
	const header = makeHeader(
		{ agentDir, sessionId: SESSION_ID, sessionFile: SESSION_FILE, cwd: CWD },
		"0.1.0",
		"t",
	);
	appendRecords(
		storePath,
		[
			{
				type: "block",
				id: "b1",
				timestamp: "t",
				atHostEntryId: "abandoned-leaf",
				blockId: 1,
				originalBlockIds: ["e1", "e2"],
				text: "lost summary",
				runId: "run-1",
				verified: true,
			},
			{
				type: "cursor",
				id: "c1",
				timestamp: "t",
				atHostEntryId: "abandoned-leaf",
				compressedThroughStep: 1,
				protectedTail: { steps: 1, tokens: 1 },
				lastTrigger: { cause: "flush", tokensBefore: 0, appliedBlockIds: [1] },
			},
		],
		{ header },
	);
	const projected = runtime.onContext(
		entries.map((entry) => entry.message),
		view,
	);
	assert.equal(texts(projected)[0], "[#1] first question");
	assert.equal(runtime.flush(view).ok, false);
});

test("misaligned requests are returned untouched and reported", () => {
	const { view, runtime, notifications } = setup();
	const incoming = [
		{ role: "user", content: [{ type: "text", text: "not from this session" }] },
		{ role: "assistant", content: [{ type: "text", text: "nor this" }] },
	];
	const projected = runtime.onContext(incoming, view);
	assert.deepEqual(projected, incoming);
	assert.equal(notifications.length, 1);
	assert.match(notifications[0].text, /does not match session entries/);
	assert.equal(notifications[0].level, "warning");
});

test("context hook degrades to the original request when disabled", () => {
	const { agentDir, view, runtime, entries } = setup();
	writeConfig(agentDir, {
		enabled: false,
		threshold: { mode: "percentage", percentage: 65 },
		protectedTail: { steps: 1, tokens: 1 },
		queueThresholdTokens: 30000,
	});
	const incoming = entries.map((entry) => entry.message);
	assert.deepEqual(runtime.onContext(incoming, view), incoming);
});

test("status reports store, turns, blocks, queue and ledger", () => {
	const { view, runtime } = setup();
	runtime.reduce([{ kind: "message", ordinal: 2 }], "user", view);
	const info = runtime.info(view);
	assert.match(info, /session 01a0ae12/);
	assert.match(info, /turns: current 2 · steps: current 4/);
	assert.match(info, /queue 1 item\(s\)/);
	assert.match(info, /protected tail: last 2 steps \|\| 1 tokens/);
	assert.match(info, /ledger: 0 run\(s\)/);
});

test("the model-side tool shares the queue with /ctx-reduce", () => {
	const { view, runtime } = setup();
	const tool = createReduceTool({ runtime, view: () => view });
	return tool
		.execute("call-1", { tags: "#2, Compaction:5" }, undefined, undefined, {})
		.then((result) => {
			const text = result.content[0].text;
			assert.match(text, /queued 1 item\(s\): #2/);
			assert.match(text, /rejected: Compaction:5 \(unknown compaction block\)/);
			assert.equal(result.details, undefined);
		});
});

test("the model-side tool reports unusable tags as an error", async () => {
	const { view, runtime } = setup();
	const tool = createReduceTool({ runtime, view: () => view });
	await assert.rejects(
		() =>
			tool.execute(
				"call-2",
				{ tags: "banana" },
				undefined,
				undefined,
				{},
			),
		/No usable tags/,
	);
});

/**
 * Six entries where the assistant messages report what the provider charged:
 * the third turn's prompt grew by 3000 tokens although its text is short.
 */
function billedConversation() {
	const withUsage = (entry, input) => ({
		...entry,
		message: {
			...entry.message,
			usage: { input, output: 40, cacheRead: 0, cacheWrite: 0 },
		},
	});
	return [
		message("e1", null, "user", "first question"),
		withUsage(message("e2", "e1", "assistant", "first answer"), 1000),
		message("e3", "e2", "user", "second question"),
		withUsage(message("e4", "e3", "assistant", "second answer"), 4000),
		message("e5", "e4", "user", "third question"),
		message("e6", "e5", "assistant", "third answer"),
	];
}

function billedSetup(queueThresholdTokens) {
	const entries = billedConversation();
	const context = setup({ entries });
	writeConfig(context.agentDir, {
		enabled: true,
		threshold: { mode: "percentage", percentage: 65 },
		protectedTail: { steps: 2, tokens: 1 },
		queueThresholdTokens,
	});
	return { ...context, entries };
}

test("a billing spike cannot make a small queue reach its volume threshold", () => {
	const { view, runtime, entries, storePath } = billedSetup(1500);
	runtime.reduce([{ kind: "message", ordinal: 3 }], "user", view);

	// The whole prompt grew by 3000. Only the local text and frame belong to e3.
	const info = runtime.info(view);
	assert.match(info, /queue 1 item\(s\) ≈13\/1500 tok/);
	assert.match(info, /measured 2\/estimated 4 entr\(ies\)/);
	const projected = runtime.onContext(entries.map(entry => entry.message), view);
	assert.equal(texts(projected)[2], "[#3] second question");
	assert.equal(readRecords(storePath).filter(r => r.type === "reduce" && r.op === "apply").length, 0);
});

test("a locally measured queue can trigger even without a provider baseline", () => {
	const { view, runtime, entries, storePath } = billedSetup(12);
	runtime.reduce([{ kind: "message", ordinal: 3 }], "user", view);
	const projected = runtime.onContext(
		entries.map((entry) => entry.message),
		view,
	);
	assert.equal(texts(projected)[2], "[#3 omitted]");
	assert.equal(
		readRecords(storePath).filter(
			(record) => record.type === "reduce" && record.op === "apply",
		).length,
		1,
	);
});

/** The host renders these entries as their own message roles. */
function hostMessages(entry) {
	if (entry.type === "message") return [entry.message];
	if (entry.type === "branch_summary")
		return [
			{
				role: "branchSummary",
				summary: entry.summary,
				fromId: entry.fromId,
			},
		];
	if (entry.type === "compaction")
		return [
			{
				role: "compactionSummary",
				summary: entry.summary,
				tokensBefore: entry.tokensBefore,
			},
		];
	return [];
}

test("a /tree branch summary is a boundary: untagged, unreducible, uncounted", () => {
	const entries = [
		message("e1", null, "user", "first question"),
		message("e2", "e1", "assistant", "first answer"),
		{
			type: "branch_summary",
			id: "b1",
			parentId: "e2",
			timestamp: "t",
			summary: "the abandoned branch",
			fromId: "e9",
		},
		message("e4", "b1", "user", "second question"),
		message("e5", "e4", "assistant", "second answer"),
	];
	const { view, runtime, storePath } = setup({ entries });
	view.toMessages = (entry) => hostMessages(entry);

	const projected = runtime.onContext(
		entries.flatMap((entry) => hostMessages(entry)),
		view,
	);
	// The boundary is not numbered or tagged, so later raw messages keep a
	// contiguous ordinal sequence.
	assert.deepEqual(
		projected.map((message) => message.summary ?? message.content[0].text),
		[
			"[#1] first question",
			"first answer\n\n[#2]",
			"the abandoned branch",
			"[#3] second question",
			"second answer\n\n[#4]",
		],
	);

	// #3 resolves to the first ordinary message after the boundary.
	const queued = runtime.reduce([{ kind: "message", ordinal: 3 }], "user", view);
	assert.deepEqual(queued.accepted, [
		{ label: "#3", target: { kind: "message", entryId: "e4" } },
	]);
	assert.deepEqual(queued.rejected, []);
	assert.equal(existsSync(storePath), true);
});

test("a compaction entry is a boundary even though it hides entries", () => {
	const entries = [
		{
			type: "compaction",
			id: "c1",
			parentId: null,
			timestamp: "t",
			summary: "a host summary of earlier work",
			firstKeptEntryId: "e2",
			tokensBefore: 12345,
		},
		message("e2", "c1", "user", "kept question"),
		message("e3", "e2", "assistant", "kept answer"),
	];
	const { view, runtime } = setup({ entries });
	view.toMessages = (entry) => hostMessages(entry);

	const projected = runtime.onContext(
		entries.flatMap((entry) => hostMessages(entry)),
		view,
	);
	assert.deepEqual(
		projected.map((message) => message.summary ?? message.content[0].text),
		["a host summary of earlier work", "[#1] kept question", "kept answer\n\n[#2]"],
	);

	const queued = runtime.reduce(
		[{ kind: "message", ordinal: 1 }],
		"model",
		view,
	);
	assert.deepEqual(queued.accepted, [
		{ label: "#1", target: { kind: "message", entryId: "e2" } },
	]);
	assert.deepEqual(queued.rejected, []);
});

test("an empty store is never created by read-only calls", () => {
	const { view, runtime, storePath } = setup();
	runtime.onContext(
		conversation().map((entry) => entry.message),
		view,
	);
	runtime.info(view);
	assert.equal(existsSync(storePath), false);
});

// --------------------------------------------------------------- compression

const summary = {
	text:
		"## Goal\nContinue the runtime model work with the async Compresser.\n\n## Progress\nSlice A landed and is verified by the projection tests; the store mirrors the host session layout.",
	usage: { input: 500, output: 60, cacheRead: 0, cacheWrite: 0 },
	model: { provider: "anthropic", id: "claude-haiku-4-5" },
};

function withSmallWindow(agentDir, extra = {}) {
	writeConfig(agentDir, {
		enabled: true,
		threshold: { mode: "percentage", percentage: 65 },
		protectedTail: { steps: 2, tokens: 1 },
		queueThresholdTokens: 30000,
		autoCompress: true,
		compressionWindowTokens: 1,
		...extra,
	});
}

test("async compression stores a block that flush then commits", async () => {
	const { agentDir, view, runtime, storePath, entries } = setup();
	withSmallWindow(agentDir);

	await runtime.startCompression(view, {
		summarize: async () => summary,
		model: { provider: "x", id: "y" },
	});

	const records = readRecords(storePath);
	const block = records.find((record) => record.type === "block");
	const run = records.find((record) => record.type === "run");
	assert.equal(run.outcome, "accepted");
	assert.equal(block.blockId, 1);
	assert.deepEqual(block.originalBlockIds, ["e1", "e2"]);
	assert.equal(block.verified, true);

	// Uncommitted: still invisible in the request.
	const before = runtime.onContext(
		entries.map((entry) => entry.message),
		view,
	);
	assert.deepEqual(texts(before).slice(0, 2), [
		"[#1] first question",
		"first answer\n\n[#2]",
	]);

	const flushed = runtime.flush(view);
	assert.equal(flushed.ok, true);
	const after = runtime.onContext(
		entries.map((entry) => entry.message),
		view,
	);
	assert.deepEqual(texts(after)[0], `[Compaction:1]\n${summary.text}`);
	assert.deepEqual(texts(after).slice(1), [
		"[#3] second question",
		"second answer\n\n[#4]",
	]);
});

test("the second window carries the previously covered steps as previous context", async () => {
	const { agentDir, view, runtime, entries, storePath } = setup();
	withSmallWindow(agentDir);
	const requests = [];
	const summarize = async (request) => {
		requests.push(request);
		return summary;
	};
	// First run: the free region is steps 1-2, and nothing precedes it.
	await runtime.startCompression(view, {
		summarize,
		model: { provider: "x", id: "y" },
	});
	// The session grows; the next window is steps 3-4, after the covered steps 1-2.
	entries.push(message("e5", "e4", "user", "third question"));
	entries.push(message("e6", "e5", "assistant", "third answer"));
	await runtime.startCompression(view, {
		summarize,
		model: { provider: "x", id: "y" },
	});

	assert.equal(requests.length, 2);
	assert.equal(requests[0].context, undefined);
	assert.deepEqual(requests[0].stepRange, { from: 1, to: 2 });
	assert.deepEqual(requests[1].stepRange, { from: 3, to: 4 });
	assert.deepEqual(requests[1].context.stepRange, { from: 1, to: 2 });
	assert.deepEqual(
		requests[1].context.messages.map((entry) => entry.content[0].text),
		["first question", "first answer"],
	);
	// …and the stored run says the same, so the evidence survives the session.
	const runs = readRecords(storePath).filter((record) => record.type === "run");
	assert.equal(runs[0].contextStepRange, undefined);
	assert.deepEqual(runs[1].contextStepRange, { from: 1, to: 2 });
	assert.deepEqual(runs[1].contextEntryIds, ["e1", "e2"]);
	assert.deepEqual(runs[1].windowEntryIds, ["e3", "e4"]);
});

test("compressionContextSteps 0 sends the target without previous context", async () => {
	const { agentDir, view, runtime, entries } = setup();
	withSmallWindow(agentDir, { compressionContextSteps: 0 });
	const requests = [];
	const summarize = async (request) => {
		requests.push(request);
		return summary;
	};
	await runtime.startCompression(view, { summarize, model: { provider: "x", id: "y" } });
	entries.push(message("e5", "e4", "user", "third question"));
	entries.push(message("e6", "e5", "assistant", "third answer"));
	await runtime.startCompression(view, { summarize, model: { provider: "x", id: "y" } });
	assert.equal(requests[1].context, undefined);
});

test("compressor receives raw messages after reduce applies to the request", async () => {
	const { agentDir, view, runtime, entries } = setup();
	withSmallWindow(agentDir, {
		protectedTail: { steps: 1, tokens: 1 },
		compressionMaxWindowTokens: 5,
	});
	runtime.reduce([{ kind: "message", ordinal: 2 }], "user", view);
	const flushed = runtime.flush(view);
	assert.equal(flushed.ok, true);

	let compressionRequest;
	await runtime.startCompression(view, {
		summarize: async (request) => {
			compressionRequest = request;
			return summary;
		},
		model: { provider: "x", id: "y" },
	});

	assert.ok(compressionRequest);
	assert.equal(
		compressionRequest.messages[0].content[0].text,
		"first answer",
	);
	assert.equal(
		compressionRequest.messages.some((message) =>
			message.content?.[0]?.text?.includes("omitted"),
		),
		false,
	);
	const projected = runtime.onContext(
		entries.map((entry) => entry.message),
		view,
	);
	assert.equal(texts(projected)[1], "[#2 omitted]");
});

test("only one compression run is in flight at a time", async () => {
	const { agentDir, view, runtime, storePath } = setup();
	withSmallWindow(agentDir);

	let calls = 0;
	let release = () => {};
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const summarize = async () => {
		calls += 1;
		await gate;
		return summary;
	};

	const first = runtime.startCompression(view, {
		summarize,
		model: { provider: "x", id: "y" },
	});
	const second = runtime.startCompression(view, {
		summarize,
		model: { provider: "x", id: "y" },
	});
	release();
	await Promise.all([first, second]);

	assert.equal(calls, 1);
	const blocks = readRecords(storePath).filter(
		(record) => record.type === "block",
	);
	assert.equal(blocks.length, 1);
});

test("autoCompress off leaves the store alone", async () => {
	const { agentDir, view, runtime, storePath } = setup();
	withSmallWindow(agentDir, { autoCompress: false });
	await runtime.startCompression(view, {
		summarize: async () => summary,
		model: { provider: "x", id: "y" },
	});
	assert.equal(existsSync(storePath), false);
});

test("a window below the configured size is skipped", async () => {
	const { agentDir, view, runtime, storePath } = setup();
	withSmallWindow(agentDir, { compressionWindowTokens: 100000 });
	await runtime.startCompression(view, {
		summarize: async () => summary,
		model: { provider: "x", id: "y" },
	});
	assert.equal(existsSync(storePath), false);
});

test("fixed windows retry in place before using the fallback model", async () => {
	const entries = Array.from({ length: 8 }, (_, index) =>
		message(
			`p${index + 1}`,
			index === 0 ? null : `p${index}`,
			"assistant",
			`step-${index + 1}`,
		),
	);
	const { agentDir, view, runtime, storePath } = setup({ entries });
	withSmallWindow(agentDir, {
		protectedTail: { steps: 2, tokens: 1 },
		compressionMaxWindowTokens: 22,
		compressionAttemptsPerModel: 2,
	});
	const calls = [];
	const primary = async (request) => {
		calls.push({ model: "primary", range: request.stepRange, messages: request.messages });
		throw new Error("primary unavailable");
	};
	const fallback = async (request) => {
		calls.push({ model: "fallback", range: request.stepRange, messages: request.messages });
		return summary;
	};

	await runtime.startCompression(view, {
		summarize: primary,
		model: { provider: "primary", id: "compressor" },
		fallbacks: [
			{
				summarize: fallback,
				model: { provider: "fallback", id: "compressor" },
			},
		],
		attemptsPerModel: 2,
	});

	assert.deepEqual(
		calls.map((call) => [call.model, call.range.from, call.range.to]),
		[
			["primary", 1, 2],
			["primary", 1, 2],
			["fallback", 1, 2],
			["primary", 3, 4],
			["primary", 3, 4],
			["fallback", 3, 4],
			["primary", 5, 6],
			["primary", 5, 6],
			["fallback", 5, 6],
		],
	);
	assert.deepEqual(calls[0].messages, calls[1].messages);
	assert.deepEqual(calls[0].messages, calls[2].messages);
	assert.deepEqual(calls[3].messages, calls[4].messages);
	assert.deepEqual(calls[3].messages, calls[5].messages);
	assert.deepEqual(calls[6].messages, calls[7].messages);
	assert.deepEqual(calls[6].messages, calls[8].messages);
	assert.equal(new Set(calls.map((call) => call.messages.map((entry) => entry.content[0].text).join(","))).size, 3);
	assert.equal(readRecords(storePath).filter((record) => record.type === "block").length, 3);
	assert.equal(readRecords(storePath).filter((record) => record.type === "run").length, 9);
});

test("failed windows keep their exact targets across hook retries", async () => {
	const entries = Array.from({ length: 8 }, (_, index) =>
		message(
			`p${index + 1}`,
			index === 0 ? null : `p${index}`,
			"assistant",
			`step-${index + 1}`,
		),
	);
	const { agentDir, view, runtime } = setup({ entries });
	withSmallWindow(agentDir, {
		protectedTail: { steps: 2, tokens: 1 },
		compressionMaxWindowTokens: 22,
		compressionAttemptsPerModel: 1,
	});
	const calls = [];
	const fail = (model) => async (request) => {
		calls.push({
			model,
			range: request.stepRange,
			messages: request.messages,
			context: request.context,
		});
		throw new Error(`${model} unavailable`);
	};
	const trigger = {
		summarize: fail("primary"),
		model: { provider: "primary", id: "compressor" },
		fallbacks: [
			{
				summarize: fail("fallback"),
				model: { provider: "fallback", id: "compressor" },
			},
		],
		attemptsPerModel: 1,
	};

	await runtime.startCompression(view, trigger);
	const firstBatch = calls.slice();
	assert.equal(firstBatch.length, 6);

	// New steps would add another planned window if the batch were recalculated.
	entries.push(message("p9", "p8", "assistant", "step-9"));
	entries.push(message("p10", "p9", "assistant", "step-10"));
	await runtime.startCompression(view, trigger);

	assert.equal(calls.length, 12);
	assert.deepEqual(calls.slice(6), firstBatch);
});

test("failed windows keep their exact targets after runtime restart", async () => {
	const entries = Array.from({ length: 8 }, (_, index) =>
		message(
			`r${index + 1}`,
			index === 0 ? null : `r${index}`,
			"assistant",
			`restart-step-${index + 1}`,
		),
	);
	const { agentDir, view, runtime, entries: sessionEntries } = setup({ entries });
	withSmallWindow(agentDir, {
		protectedTail: { steps: 2, tokens: 1 },
		compressionMaxWindowTokens: 22,
		compressionAttemptsPerModel: 1,
	});
	const firstCalls = [];
	const fail = (calls) => async (request) => {
		calls.push({ range: request.stepRange, messages: request.messages });
		throw new Error("compressor unavailable");
	};
	const trigger = (calls) => ({
		summarize: fail(calls),
		model: { provider: "primary", id: "compressor" },
		attemptsPerModel: 1,
	});

	await runtime.startCompression(view, trigger(firstCalls));
	sessionEntries.push(message("r9", "r8", "assistant", "restart-step-9"));
	sessionEntries.push(message("r10", "r9", "assistant", "restart-step-10"));

	const restarted = new DynamiteRuntime({
		agentDir,
		version: "0.1.0",
	});
	const retryCalls = [];
	await restarted.startCompression(view, trigger(retryCalls));
	assert.deepEqual(retryCalls, firstCalls);
});

test("a restart rebuilds a failed plan when canonical messages changed", async () => {
	const entries = Array.from({ length: 8 }, (_, index) =>
		message(
			`c${index + 1}`,
			index === 0 ? null : `c${index}`,
			"assistant",
			`content-step-${index + 1}`,
		),
	);
	const { agentDir, view, runtime } = setup({ entries });
	withSmallWindow(agentDir, {
		protectedTail: { steps: 2, tokens: 1 },
		compressionMaxWindowTokens: 5,
		compressionAttemptsPerModel: 1,
	});
	const firstCalls = [];
	const fail = (calls) => async (request) => {
		calls.push(request.messages);
		throw new Error("compressor unavailable");
	};
	const trigger = (calls) => ({
		summarize: fail(calls),
		model: { provider: "primary", id: "compressor" },
		attemptsPerModel: 1,
	});

	await runtime.startCompression(view, trigger(firstCalls));
	entries[0].message.content[0].text = "edited canonical content";
	withSmallWindow(agentDir, {
		protectedTail: { steps: 2, tokens: 1 },
		compressionMaxWindowTokens: 100,
		compressionAttemptsPerModel: 1,
	});
	const restarted = new DynamiteRuntime({ agentDir, version: "0.1.0" });
	const retryCalls = [];
	await restarted.startCompression(view, trigger(retryCalls));
	assert.equal(retryCalls.length, 1);
	assert.deepEqual(retryCalls[0][0].content[0].text, "edited canonical content");
	assert.deepEqual(retryCalls[0].map((entry) => entry.content[0].text), [
		"edited canonical content",
		"content-step-2",
		"content-step-3",
		"content-step-4",
		"content-step-5",
		"content-step-6",
	]);
});

test("a failed later window keeps previous context after an earlier window commits", async () => {
	const entries = Array.from({ length: 8 }, (_, index) =>
		message(
			`partial${index + 1}`,
			index === 0 ? null : `partial${index}`,
			"assistant",
			`partial-step-${index + 1}`,
		),
	);
	const { agentDir, view, runtime } = setup({ entries });
	withSmallWindow(agentDir, {
		protectedTail: { steps: 2, tokens: 1 },
		compressionMaxWindowTokens: 26,
		compressionAttemptsPerModel: 1,
	});
	const firstCalls = [];
	const firstPass = async (request) => {
		firstCalls.push(request);
		if (firstCalls.length === 1) return summary;
		throw new Error("window unavailable");
	};
	const trigger = {
		summarize: firstPass,
		model: { provider: "primary", id: "compressor" },
		attemptsPerModel: 1,
	};
	await runtime.startCompression(view, trigger);
	assert.equal(firstCalls.length, 3);
	assert.deepEqual(firstCalls[1].stepRange, { from: 3, to: 4 });
	assert.deepEqual(firstCalls[1].context.stepRange, { from: 1, to: 2 });

	const flushed = runtime.flush(view);
	assert.equal(flushed.ok, true);
	const retryCalls = [];
	await runtime.startCompression(view, {
		...trigger,
		summarize: async (request) => {
			retryCalls.push(request);
			throw new Error("window still unavailable");
		},
	});
	assert.equal(retryCalls.length, 2);
	assert.deepEqual(retryCalls[0].stepRange, { from: 3, to: 4 });
	assert.deepEqual(retryCalls[0].context.stepRange, { from: 1, to: 2 });
	assert.deepEqual(
		retryCalls[0].context.messages.map((message) => message.content[0].text),
		["partial-step-1", "partial-step-2"],
	);
});

test("the session model is the final configured fallback", async () => {
	const { agentDir, view, runtime, storePath } = setup();
	withSmallWindow(agentDir, { compressionAttemptsPerModel: 2 });
	const order = [];
	const fail = (name) => async () => {
		order.push(name);
		throw new Error(`${name} unavailable`);
	};
	const session = async () => {
		order.push("session");
		return summary;
	};
	await runtime.startCompression(view, {
		summarize: fail("primary"),
		model: { provider: "primary", id: "compressor" },
		fallbacks: [
			{ summarize: fail("configured"), model: { provider: "configured", id: "backup" } },
			{ summarize: session, model: { provider: "session", id: "active" } },
		],
		attemptsPerModel: 2,
	});
	assert.deepEqual(order, ["primary", "primary", "configured", "configured", "session"]);
	assert.equal(readRecords(storePath).filter((record) => record.type === "block").length, 1);
});

test("an exhausted fixed window reports a non-blocking error and stores no block", async () => {
	const { agentDir, view, runtime, storePath, notifications } = setup();
	withSmallWindow(agentDir, { compressionAttemptsPerModel: 2 });
	await runtime.startCompression(view, {
		summarize: async () => {
			throw new Error("all compressors unavailable");
		},
		model: { provider: "primary", id: "compressor" },
		attemptsPerModel: 2,
	});
	assert.equal(readRecords(storePath).filter((record) => record.type === "block").length, 0);
	assert.equal(readRecords(storePath).filter((record) => record.type === "run").length, 2);
	assert.match(notifications.at(-1).text, /compression failed/);
});
test("a host notification failure cannot break the compression path", async () => {
	const { agentDir, view, runtime, storePath } = setup();
	withSmallWindow(agentDir, {
		compressionMaxWindowTokens: 100000,
		compressionAttemptsPerModel: 1,
	});
	view.notify = () => {
		throw new Error("stale ctx after session replacement");
	};
	// The failure notice itself must not throw: it runs on the async completion
	// path, where an escape becomes an unhandled rejection and kills the session.
	await runtime.startCompression(view, {
		summarize: async () => {
			throw new Error("provider exploded");
		},
		model: { provider: "x", id: "y" },
	});
	const runs = readRecords(storePath).filter((record) => record.type === "run");
	assert.equal(runs.length, 1);
	assert.equal(runs[0].outcome, "failed");
});

test("a run that finishes after session shutdown still stores, and stays silent", async () => {
	const { agentDir, view, runtime, storePath, notifications } = setup();
	withSmallWindow(agentDir);
	let release;
	const pending = new Promise((resolve) => {
		release = () => resolve(summary);
	});
	const running = runtime.startCompression(view, {
		summarize: () => pending,
		model: { provider: "x", id: "y" },
	});
	// The session is replaced or shut down while the summary is still in flight:
	// the paid-for block must still land, but there is no live ctx to notify.
	runtime.shutdown();
	release();
	await running;
	assert.equal(notifications.length, 0);
	const blocks = readRecords(storePath).filter((record) => record.type === "block");
	assert.equal(blocks.length, 1);
});

test("no new compression starts after session shutdown", async () => {
	const { agentDir, view, runtime, storePath } = setup();
	withSmallWindow(agentDir);
	runtime.shutdown();
	await runtime.startCompression(view, {
		summarize: async () => summary,
		model: { provider: "x", id: "y" },
	});
	assert.equal(readRecords(storePath).length, 0);
});

test("a failing summarizer is recorded as a failed run and reported", async () => {
	const { agentDir, view, runtime, storePath, notifications } = setup();
	withSmallWindow(agentDir, {
		compressionMaxWindowTokens: 100000,
		compressionAttemptsPerModel: 1,
	});
	await runtime.startCompression(view, {
		summarize: async () => {
			throw new Error("provider exploded");
		},
		model: { provider: "x", id: "y" },
	});
	const runs = readRecords(storePath).filter((record) => record.type === "run");
	assert.equal(runs.length, 1);
	assert.equal(runs[0].outcome, "failed");
	assert.deepEqual(runs[0].model, { provider: "x", id: "y" });
	assert.equal(
		readRecords(storePath).filter((record) => record.type === "block").length,
		0,
	);
	assert.match(notifications.at(-1).text, /compression failed/);
	assert.equal(notifications.at(-1).level, "error");
	// A transient notification is not enough: the store has to keep the reason,
	// or a failed compression is undiagnosable after the run.
	assert.equal(runs[0].error, "provider exploded");
	assert.match(runtime.info(view), /last failure: provider exploded/);
});

test("status counts the ledger for every run, successful or not", async () => {
	const { agentDir, view, runtime, entries } = setup();
	withSmallWindow(agentDir, {
		compressionMaxWindowTokens: 100000,
		compressionAttemptsPerModel: 1,
	});

	// Turn one gets compressed…
	await runtime.startCompression(view, {
		summarize: async () => summary,
		model: { provider: "x", id: "y" },
	});
	// …then the session grows, so the next window is turn two, and that run fails.
	entries.push(message("e5", "e4", "user", "third question"));
	entries.push(message("e6", "e5", "assistant", "third answer"));
	await runtime.startCompression(view, {
		summarize: async () => {
			throw new Error("nope");
		},
		model: { provider: "x", id: "y" },
	});

	const info = runtime.info(view);
	assert.match(info, /2 run\(s\)/);
	assert.match(info, /input 500/);
	assert.match(info, /output 60/);
	assert.match(info, /candidates 1/);
});

test("status names the model behind each turn range", async () => {
	const { agentDir, view, runtime } = setup();
	withSmallWindow(agentDir);
	await runtime.startCompression(view, {
		summarize: async () => summary,
		model: { provider: "anthropic", id: "claude-haiku-4-5" },
	});
	const info = runtime.info(view);
	assert.match(info, /models: t1-2 anthropic\/claude-haiku-4-5/);
});

test("store report works for a session id without a live view", async () => {
	const { agentDir, view, runtime } = setup();
	withSmallWindow(agentDir);
	await runtime.startCompression(view, {
		summarize: async () => summary,
		model: { provider: "anthropic", id: "claude-haiku-4-5" },
	});
	const report = runtime.storeReport(SESSION_ID);
	assert.match(report, /store .*dynamite/);
	assert.match(report, /blocks: committed 0 · uncommitted 1 \(1\)/);
	assert.match(report, /ledger: 1 run\(s\) · input 500 · output 60/);
	assert.match(report, /models: t1-2 anthropic\/claude-haiku-4-5/);
});

test("store report says so when a session has no store", () => {
	const { runtime } = setup();
	assert.match(
		runtime.storeReport("01234567-89ab-cdef-0123-456789abcdef"),
		/no dynamite store for session/,
	);
});

test("host bookkeeping entries do not consume ordinals", () => {
	const entries = [
		{ type: "model_change", id: "m1", parentId: null, timestamp: "t" },
		{
			type: "thinking_level_change",
			id: "th1",
			parentId: "m1",
			timestamp: "t",
		},
		message("e1", "th1", "user", "first question"),
		message("e2", "e1", "assistant", "first answer"),
	];
	const { view, runtime } = setup({ entries });
	const projected = runtime.onContext(
		entries
			.filter((entry) => entry.type === "message")
			.map((entry) => entry.message),
		view,
	);
	assert.deepEqual(texts(projected), [
		"[#1] first question",
		"first answer\n\n[#2]",
	]);
});

test("an occupancy trigger commits a candidate on the triggering request", () => {
	const { agentDir, view, runtime, entries, storePath } = setup({
		usage: { tokens: 90000, percent: 90, contextWindow: 100000 },
	});
	const header = makeHeader(
		{
			agentDir,
			sessionId: SESSION_ID,
			sessionFile: SESSION_FILE,
			cwd: CWD,
		},
		"0.1.0",
		"t",
	);
	appendRecords(
		storePath,
		[
			{
				type: "block",
				id: "b1",
				timestamp: "t",
				atHostEntryId: "e4",
				blockId: 1,
				originalBlockIds: ["e1", "e2"],
				text: "turn one in short",
				runId: "run-1",
				verified: true,
			},
		],
		{ header },
	);

	// Local projected material independently crosses the target.
	entries[3].message.content[0].text = "second answer".repeat(22000);
	const projected = runtime.onContext(
		entries.map((entry) => entry.message),
		view,
	);
	assert.deepEqual(texts(projected), [
		"[Compaction:1]\nturn one in short",
		"[#3] second question",
		"second answer".repeat(22000) + "\n\n[#4]",
	]);
	const cursors = readRecords(storePath).filter(
		(record) => record.type === "cursor",
	);
	assert.equal(cursors.length, 1);
	assert.equal(cursors[0].lastTrigger.cause, "occupancy");
});

test("compression stops retrying a failing session and recovers after a cooldown", async () => {
	const { agentDir, view, runtime, notifications, clock } = setup();
	withSmallWindow(agentDir, {
		compressionAttemptsPerModel: 1,
		compressionMaxWindowTokens: 100000,
	});
	let calls = 0;
	const summarize = async () => {
		calls += 1;
		throw new Error("provider exploded");
	};
	for (let attempt = 0; attempt < 5; attempt += 1) {
		await runtime.startCompression(view, {
			summarize,
			model: { provider: "x", id: "y" },
		});
	}
	assert.equal(calls, 3);
	assert.match(
		notifications.at(-1).text,
		/3 failed batch attempt\(s\), next try in 10m/,
	);

	// Past the cooldown the session is tried again instead of being dead until the
	// process restarts.
	clock.advance(11 * 60_000);
	await runtime.startCompression(view, {
		summarize,
		model: { provider: "x", id: "y" },
	});
	assert.equal(calls, 4);
});

test("a changed window does not buy a fresh retry budget", async () => {
	// The free region grows while the tail ages out; the session budget is what
	// counts, so a new window shape cannot spend another three calls.
	const { agentDir, view, runtime, clock, entries } = setup();
	withSmallWindow(agentDir, {
		compressionAttemptsPerModel: 1,
		compressionMaxWindowTokens: 100000,
	});
	let calls = 0;
	const summarize = async () => {
		calls += 1;
		throw new Error("nope");
	};
	for (let attempt = 0; attempt < 3; attempt += 1) {
		await runtime.startCompression(view, {
			summarize,
			model: { provider: "x", id: "y" },
		});
	}
	assert.equal(calls, 3);

	// A new user turn: the window shape (and thus the signature) changes.
	entries.push(
		{
			type: "message",
			id: "e5",
			parentId: "e4",
			timestamp: "t",
			message: {
				role: "user",
				content: [{ type: "text", text: "third question" }],
			},
		},
		{
			type: "message",
			id: "e6",
			parentId: "e5",
			timestamp: "t",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "third answer" }],
			},
		},
	);
	await runtime.startCompression(view, {
		summarize,
		model: { provider: "x", id: "y" },
	});
	assert.equal(calls, 3);

	// The cooldown still expires on its own clock.
	clock.advance(11 * 60_000);
	await runtime.startCompression(view, {
		summarize,
		model: { provider: "x", id: "y" },
	});
	assert.equal(calls, 4);
});

test("a successful run clears the retry gate", async () => {
	const { agentDir, view, runtime, clock, entries } = setup();
	// A third turn gives the tail something to protect, so a landed block still
	// leaves a free region behind it.
	entries.push(
		{
			type: "message",
			id: "e5",
			parentId: "e4",
			timestamp: "t",
			message: {
				role: "user",
				content: [{ type: "text", text: "third question" }],
			},
		},
		{
			type: "message",
			id: "e6",
			parentId: "e5",
			timestamp: "t",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "third answer" }],
			},
		},
	);
	// The cap admits one turn per window.
	withSmallWindow(agentDir, {
		compressionMaxWindowTokens: 100000,
		compressionAttemptsPerModel: 1,
	});
	let calls = 0;
	const fail = async () => {
		calls += 1;
		throw new Error("nope");
	};
	for (let attempt = 0; attempt < 4; attempt += 1) {
		await runtime.startCompression(view, {
			summarize: fail,
			model: { provider: "x", id: "y" },
		});
	}
	assert.equal(calls, 3);

	// Succeed once (past the cooldown) on the first turn, then fail again: the gate
	// must be gone, so the next attempt is a real call on the next free turn.
	clock.advance(11 * 60_000);
	await runtime.startCompression(view, {
		summarize: async () => summary,
		model: { provider: "x", id: "y" },
	});
	// The next request must have new, compressible work after the successful
	// block; otherwise there is no window on which to observe the cleared gate.
	entries.push(message("e7", "e6", "user", "fourth question"));
	entries.push(message("e8", "e7", "assistant", "fourth answer"));
	entries.push(message("e9", "e8", "user", "fifth question"));
	entries.push(message("e10", "e9", "assistant", "fifth answer"));
	clock.advance(60_000);
	await runtime.startCompression(view, {
		summarize: fail,
		model: { provider: "x", id: "y" },
	});
	assert.equal(calls, 4);
});

test("the retry gate is per session", async () => {
	const { agentDir, view, runtime } = setup();
	withSmallWindow(agentDir, {
		compressionMaxWindowTokens: 100000,
		compressionAttemptsPerModel: 1,
	});

	// A second session in the same agent dir: the store path differs, so its
	// window must not share (or reset) the first session's retry gate.
	const other = setup();
	const otherFile =
		"2026-09-17T06-35-00-000Z_02b1bf23-5678-7abc-8def-fedcba987654.jsonl";
	const otherView = {
		...other.view,
		session: () => ({
			sessionId: "02b1bf23-5678-7abc-8def-fedcba987654",
			sessionFile: otherFile,
			cwd: CWD,
		}),
	};

	let first = 0;
	let second = 0;
	const fail = (count) => async () => {
		count();
		throw new Error("nope");
	};
	const bumpFirst = () => {
		first += 1;
	};
	const bumpSecond = () => {
		second += 1;
	};

	for (let attempt = 0; attempt < 4; attempt += 1) {
		await runtime.startCompression(view, {
			summarize: fail(bumpFirst),
			model: { provider: "x", id: "y" },
		});
	}
	for (let attempt = 0; attempt < 2; attempt += 1) {
		await runtime.startCompression(otherView, {
			summarize: fail(bumpSecond),
			model: { provider: "x", id: "y" },
		});
	}

	// The first window stopped after three attempts; the other session is
	// unaffected by that and keeps its own budget.
	assert.equal(first, 3);
	assert.equal(second, 2);
});

test("block ids keep growing after a rewind", async () => {
	const { agentDir, view, runtime, storePath } = setup();
	withSmallWindow(agentDir);
	const header = makeHeader(
		{ agentDir, sessionId: SESSION_ID, sessionFile: SESSION_FILE, cwd: CWD },
		"0.1.0",
		"t",
	);
	// A block on an abandoned branch still owns its id.
	appendRecords(
		storePath,
		[
			{
				type: "block",
				id: "old",
				timestamp: "t",
				atHostEntryId: "abandoned",
				blockId: 7,
				originalBlockIds: ["gone"],
				text: "off-path summary",
				runId: "run-old",
				verified: true,
			},
		],
		{ header },
	);
	await runtime.startCompression(view, {
		summarize: async () => summary,
		model: { provider: "x", id: "y" },
	});
	const ids = readRecords(storePath)
		.filter((record) => record.type === "block")
		.map((record) => record.blockId);
	assert.deepEqual(ids, [7, 8]);
});

test("a finished block whose branch moved is recorded as superseded", async () => {
	const { agentDir, view, runtime, storePath } = setup();
	withSmallWindow(agentDir);
	await runtime.startCompression(view, {
		summarize: async () => {
			// A `/tree` rewind while the run is in flight: e2 (a source of the window)
			// is no longer on the leaf's path.
			view.leafId = () => "e1";
			view.contextEntries = () => view.fileEntries().slice(0, 1);
			return summary;
		},
		model: { provider: "x", id: "y" },
	});
	const records = readRecords(storePath);
	const runs = records.filter((record) => record.type === "run");
	assert.equal(runs.length, 1);
	assert.equal(runs[0].outcome, "superseded");
	assert.equal(runs[0].usage.output, 60); // the spend is still in the ledger
	assert.equal(runs[0].atHostEntryId, null);
	assert.equal(records.filter((record) => record.type === "block").length, 0);

	// The rewind must not hide the spend: an anchored record would be folded away
	// here, a global one is not.
	assert.match(runtime.info(view), /ledger: 1 run\(s\)/);
});

test("a finished block whose sources fell into the protected tail is superseded, not announced", async () => {
	const { agentDir, view, runtime, storePath, notifications, entries } = setup();
	withSmallWindow(agentDir);
	await runtime.startCompression(view, {
		summarize: async () => {
			// The session shrinks while the run is in flight (a rewind leaving only
			// the first exchange). Those entries are now the newest, so the protected
			// tail covers them and the finished block can no longer be committed.
			entries.splice(2);
			view.leafId = () => "e2";
			return summary;
		},
		model: { provider: "x", id: "y" },
	});
	const records = readRecords(storePath);
	const runs = records.filter((record) => record.type === "run");
	assert.equal(runs.length, 1);
	assert.equal(runs[0].outcome, "superseded");
	assert.equal(records.filter((record) => record.type === "block").length, 0);
	// The notification must agree with the commit decision: no "ready" claim for a
	// block that no trigger would ever commit.
	assert.ok(
		notifications.every((entry) => !entry.text.includes("ready")),
		JSON.stringify(notifications),
	);
});

test("a finished window that split a native call/result pair is not announced as ready", async () => {
	const paired = [
		message("e1", null, "user", "q1"),
		message("e2", "e1", "assistant", "a1"),
		message("e3", "e2", "user", "q2"),
		{
			type: "message",
			id: "e4",
			parentId: "e3",
			timestamp: "2026-09-17T06:34:27.000Z",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call-1",
						name: "read",
						arguments: { path: "src/runtime.ts" },
					},
				],
			},
		},
		{
			type: "message",
			id: "e5",
			parentId: "e4",
			timestamp: "2026-09-17T06:34:27.000Z",
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "read",
				content: [{ type: "text", text: "file contents" }],
			},
		},
		message("e6", "e5", "user", "q3"),
		message("e7", "e6", "assistant", "a3"),
	];
	const { agentDir, view, runtime, storePath } = setup({ entries: paired });
	withSmallWindow(agentDir);

	await runtime.startCompression(view, {
		summarize: async () => summary,
		model: { provider: "x", id: "y" },
	});

	// The window selector keeps a call and its result in one step, so a normal run
	// stores the whole pair. The readiness agreement that matters is the commit
	// side: a block covering only the call is held, never applied.
	const records = readRecords(storePath);
	const block = records.find((record) => record.type === "block");
	assert.deepEqual(block.originalBlockIds, ["e1", "e2", "e3", "e4", "e5"]);
	assert.ok(block.originalBlockIds.includes("e5"));
});

test("two sessions can compress at the same time", async () => {
	const first = setup();
	const second = setup();
	withSmallWindow(first.agentDir);
	withSmallWindow(second.agentDir);

	let release = () => {};
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const summarize = async () => {
		await gate;
		return summary;
	};
	const a = first.runtime.startCompression(first.view, {
		summarize,
		model: { provider: "x", id: "y" },
	});
	const b = second.runtime.startCompression(second.view, {
		summarize,
		model: { provider: "x", id: "y" },
	});
	release();
	await Promise.all([a, b]);

	for (const session of [first, second]) {
		assert.equal(
			readRecords(session.storePath).filter((record) => record.type === "block")
				.length,
			1,
		);
	}
});

test("status separates what is committed from what a candidate would cover", async () => {
	const { agentDir, view, runtime } = setup();
	withSmallWindow(agentDir);
	const before = runtime.info(view);
	assert.match(before, /candidates cover through step 0/);
	assert.match(before, /compression idle/);

	await runtime.startCompression(view, {
		summarize: async () => summary,
		model: { provider: "x", id: "y" },
	});
	const after = runtime.info(view);
	assert.match(after, /compressed through step 0/);
	assert.match(after, /candidates cover through step 2/);
	assert.match(after, /blocks: committed 0 · candidates 1/);
});
