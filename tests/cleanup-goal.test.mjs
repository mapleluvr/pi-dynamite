import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { fixture } from "./fixture-session.mjs";
import { configPath, normalizeConfig, readConfig, writeConfig } from "../src/config.ts";
import { contextSummary } from "../src/prompt.ts";
import { editTarget, workbenchPanel, sessionView } from "../src/workbench.ts";

function session(t) {
	const f = fixture();
	t.after(() => { f.rt.shutdown(); rmSync(f.agentDir, { recursive: true, force: true }); });
	f.host.contextWindow = 272000;
	f.cfg.threshold.tokens = 250000;
	writeConfig(f.agentDir, f.cfg);
	return f;
}

test("a saved override is a percent of the effective trigger; invalid settings fall back to Auto", () => {
	for (const value of [0, 100, -1, 2.2, "60%", null]) {
		const { config, warnings } = normalizeConfig({ cleanupGoalPercent: value });
		assert.equal(config.cleanupGoalPercent, undefined);
		assert.match(warnings.join(), /cleanupGoalPercent/);
	}
	assert.equal(normalizeConfig({ cleanupGoalPercent: 75 }).config.cleanupGoalPercent, 75);
});

test("one policy draft: change trigger and goal, preview, cancel, save, reset and guard stale route", async t => {
	const f = session(t);
	const route = { ...f.host.feedbackModel, contextWindow: 272000 };
	const path = configPath(f.agentDir), original = readFileSync(path, "utf8");
	async function attempt(save, current = () => route) {
		const flow = [
			[/Cleanup trigger/, "500k · fixed"],
			[/375,000[\s\S]*125,000/, "Change goal…"],
			[/After cleanup/, "60% · 300,000"],
			[/300,000[\s\S]*200,000/, save ? "Save policy" : undefined],
		];
		const ui = { select:async (title,opts) => {
			const [pattern,item] = flow.shift();
			assert.match(title,pattern);
			assert.equal(readFileSync(path,"utf8"),original);
			if (item) assert.ok(opts.includes(item),opts.join());
			return item;
		} };
		await editTarget(ui,f.agentDir,readConfig(f.agentDir).config,route,current);
		assert.equal(flow.length,0);
	}
	await attempt(false);
	await assert.rejects(attempt(true,()=>({...route,provider:"new"})), /changed/);
	assert.equal(readFileSync(path,"utf8"),original);
	await attempt(true);
	const cfg = readConfig(f.agentDir).config;
	assert.equal(cfg.threshold.tokens,500000);
	assert.equal(cfg.cleanupGoalPercent,60);
	const ui = {select: async (title,items) => title === "After cleanup" ? items.find(s=>s.startsWith("Auto")) : "Save policy"};
	await editTarget(ui,f.agentDir,cfg,route,()=>route,undefined,"cleanupGoal");
	assert.equal(readConfig(f.agentDir).config.cleanupGoalPercent,undefined);
});

test("the trigger, goal, immediate preview and projected gap are distinct; no ready-weight double credit", t => {
	const f = session(t);
	const status = f.rt.status(f.host);
	status.occupancy = {tokens:232000,contextWindow:272000};
	status.queue = { count: 18, tokens: 99999, ready: 12, waiting: {protected:6} };
	status.changes.preview = 200000;
	const cfg = readConfig(f.agentDir).config;
	const page = id => Object.fromEntries(workbenchPanel(cfg,status).categories.find(p=>p.id===id).rows.map(row=>[row.id,row]));
	for (const id of ["session","settings"]) {
		assert.match(page(id).cleanupGoal.currentValue,/Auto.*150,000/);
		assert.equal(page(id).cleanupGoal.kind,"target");
	}
	assert.match(page("changes").gap.currentValue,/68,000/);
	assert.match(page("changes").progress.currentValue,/32%.*32,000.*100,000/);
	status.changes.preview = 110000;
	assert.match(page("changes").progress.currentValue,/100%.*122,000.*100,000/);
	assert.match(page("changes").gap.currentValue,/~0 tokens/);
	status.changes.preview = 200000;
	assert.match(page("changes").preview.currentValue,/200,000/);
	assert.match(contextSummary(status,cfg),/18,000 below trigger[\s\S]*250,000[\s\S]*150,000[\s\S]*200,000/);
	status.occupancy.tokens = 190000;
	assert.equal(sessionView(status,cfg).over,false);
	const relative = { ...cfg, threshold:{mode:"percentage",percentage:65} };
	assert.match(sessionView(status,relative).goal,/106,080/);
	status.occupancy.contextWindow = 1048576;
	assert.match(sessionView(status,relative).goal,/511,180/);
	assert.match(sessionView(status,{...relative,cleanupGoalPercent:70}).goal,/477,101/);
	status.occupancy.contextWindow = undefined;
	assert.doesNotMatch(sessionView(status,relative).goal,/\d/);
});

test("an oversized historical provider input cannot move the profile trigger during preparation", t => {
	const f = session(t);
	f.host.contextWindow = 20000;
	writeConfig(f.agentDir,{...f.cfg,threshold:{mode:"percentage",percentage:65}});
	f.add("user","old ".repeat(600));
	for (let i=0;i<4;i++) {
		f.add("assistant","ok",{stopReason:"stop"});
		f.add("user","work");
	}
	f.rt.reduce([{kind:"message",ordinal:1}],"user",f.host);
	// Isolate the planner observation: a provider accepted more than the catalog window
	// in the past, and the current request now contains substantially less.
	const planner = f.rt.planner;
	f.rt.planner = request => planner({...request,evidence:{...request.evidence,provenInput:40000}});
	f.project();
	f.add("assistant","ok",{stopReason:"stop"});
	f.add("user","work".repeat(12700));
	const status = f.rt.status(f.host);
	assert.match(sessionView(status,readConfig(f.agentDir).config).target,/13,000/);
	assert.ok(status.occupancy.tokens > 13000 && status.occupancy.tokens < 16000);
	assert.match(f.project()[0].content[0].text,/omitted/);
});

test("switching model window invalidates an open percentage-policy batch confirmation", t => {
	const f = session(t);
	writeConfig(f.agentDir,{...f.cfg,threshold:{mode:"percentage",percentage:65}});
	for (let i=0;i<5;i++) {
		f.add("user","original ".repeat(60));
		f.add("assistant","ok");
	}
	f.rt.reduce([{kind:"message",ordinal:1}],"user",f.host);
	const key = f.rt.status(f.host).changes.key;
	assert.ok(key);
	f.host.contextWindow = 1048576;
	assert.equal(f.rt.flush(f.host,key).ok,false);
	assert.equal(f.rt.status(f.host).queue.count,1);
});

test("manual application saves its own landing estimate and policy; later preferences do not rewrite it", t => {
	const f = session(t);
	for (let i=0;i<8;i++) {
		f.add("user","data ".repeat(256));
		f.add("assistant","answer",{stopReason:"stop"});
	}
	f.rt.reduce([{kind:"message",ordinal:1}],"user",f.host);
	const before = f.rt.status(f.host);
	assert.ok(before.changes.preview < before.occupancy.tokens);
	assert.equal(f.rt.flush(f.host,before.changes.key).ok,true);
	writeConfig(f.agentDir,{...f.cfg,cleanupGoalPercent:80});
	f.reset();
	const after = f.rt.status(f.host);
	assert.deepEqual(after.changes.landing,{
		trigger:250000,goal:150000,before:before.occupancy.tokens,projected:before.changes.preview,
	});
	assert.equal(after.occupancy.tokens,before.changes.preview);
	assert.match(f.rt.info(f.host),/goal.*200,000[\s\S]*last cleanup.*150,000/);
});

test("a cold /ctx-flush records the landing in the original SQLite journal", t => {
	const f = session(t);
	for (let i=0;i<7;i++) {
		f.add("user", "words ".repeat(80));
		f.add("assistant","ok");
	}
	f.rt.reduce([{kind:"message",ordinal:1}],"user",f.host);
	f.reset();
	assert.equal(f.rt.flush(f.host).ok,true);
	f.reset();
	assert.equal(f.rt.status(f.host).queue.count,0);
	assert.equal(f.rt.status(f.host).changes.landing.goal,150000);
});

test("an admitted application links policy, projection and cache evidence to its own reply only", t => {
	const f = session(t);
	const route = { provider: "example", api: "openai-responses", model: "gpt-6.3-astra", contextWindow: 272000, maxTokens: 9000 };
	f.host.feedbackModel = route;
	writeConfig(f.agentDir,{ ...f.cfg, threshold: {mode:"tokens",tokens:1200}, cleanupGoalPercent:70 });
	for (let i=0;i<9;i++) {
		f.add("user","data ".repeat(500));
		f.add("assistant","ok");
	}
	f.rt.reduce([{kind:"message",ordinal:1}],"user",f.host);
	const status = f.rt.status(f.host);
	const payload = { model:route.model, input:[{role:"user",content:"last task"}] };
	f.project();
	assert.equal(f.rt.status(f.host).changes.landing,undefined);
	f.rt.admit(f.host,payload,route);
	const reply = { ...route, role:"assistant", content:[{type:"text",text:"done"}], stopReason:"stop",
		usage:{input:50,cacheRead:100,cacheWrite:10,output:1,totalTokens:161} };
	const receipt = f.rt.requestFinished(true,160,undefined,reply);
	assert.deepEqual(receipt.meter.cleanup,{trigger:1200,goal:840,before:status.occupancy.tokens,
		projected:status.changes.preview,applied:true,cacheRead:100});
	assert.equal(f.rt.status(f.host).changes.landing.projected,status.changes.preview);
	f.add("assistant","done",reply);
	f.add("user","next");
	f.project();
	f.rt.admit(f.host,payload,route);
	assert.equal(f.rt.requestFinished(false,undefined,undefined,reply).meter,undefined);
});
