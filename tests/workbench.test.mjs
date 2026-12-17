import test from "node:test";
import assert from "node:assert/strict";
import { dirname } from "node:path";
import { makeHeader, storePathFor } from "../src/store.ts";
import { mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { fixture } from "./fixture-session.mjs";
import { journalPath, inspectJournal, SessionJournal } from "../src/journal.ts";
import { configPath, readConfig, writeConfig } from "../src/config.ts";
import { contextSummary } from "../src/prompt.ts";
import { routeCategory } from "../src/route-settings.ts";
import { panelRows, applyPanelChange } from "../src/panel.ts";
import { DynamitePanel } from "../src/tui-panel.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as workbench from "../src/workbench.ts";

function session(t) {
	const f = fixture();
	t.after(() => {
		f.rt.shutdown();
		rmSync(f.agentDir, { recursive: true, force: true });
	});
	f.host.feedbackModel = { provider: "AnyRouter", model: "gemini-4-neon-cc-format", api: "anthropic-messages" };
	f.host.contextWindow = 1048576;
	f.host.endpoint = "https://private.invalid/?key";
	f.path = journalPath(f.agentDir, "id");
	f.config = () => readConfig(f.agentDir).config;
	return f;
}

test("Session and quick view put working pressure before catalog capacity, including on narrow terminals", t => {
	const f = session(t);
	f.add("user", "start");
	const config = { ...f.config(), threshold: { mode: "tokens", tokens: 250000 } };
	const status = f.rt.status(f.host);
	status.occupancy = { tokens: 309799, contextWindow: 1048576, state: "learning", percent: 29.54 };
	status.queue = { count: 24, tokens: 741, ready: 5, waiting: { protected: 19 } };
	const route = { ...f.host.feedbackModel, contextWindow: 1048576, maxTokens: 65536, baseUrl: f.host.endpoint };
	const model = workbench.workbenchPanel(config, status, routeCategory(config, route, f.agentDir, status));
	assert.equal(model.categories[0].label, "Session");
	assert.doesNotMatch(JSON.stringify(model), /private.invalid|inactive|config\.json/);
	const panel = new DynamitePanel({ ...model, initialState: model.initialState, theme: { fg: (_,s) => s },
		keybindings: { getKeys: () => ["key"], matches: () => false }, requestRender() {}, done: assert.fail });
	const quick = contextSummary(status, config);
	for (const width of [52, 80, 96, 120, 52]) {
		const rows = panel.render(width);
		assert(rows.every(row => visibleWidth(row) <= width));
		for (const text of [quick, rows.join("\n")]) {
			assert.match(text, /309,799.*59,799 over trigger/);
			assert.match(text, /5 ready · 19 protected/);
			assert.match(text, /250,000/);
			assert.match(text, /30%/);
			assert(text.indexOf("59,799") < text.indexOf("30%"));
		}
	}
	assert.equal(existsSync(f.path), false, "inspecting a new Session must not initialize a writer");
});

test("preview and inspection leave the queue, receipt history and next projection intact; stale approval cannot flush a new batch", t => {
	const f = session(t);
	for (let i=1;i<=6;i++) {
		f.add("user", "sample "+i+" ".repeat(20)+"data ".repeat(160));
		f.add("assistant", "answer "+i);
	}
	const queue = ordinal => f.rt.reduce([{ kind: "message", ordinal }], "user", f.host);
	queue(1); queue(11);
	const before = inspectJournal(f.path);
	const status = f.rt.status(f.host);
	assert.deepEqual(status.queue.waiting, { protected: 1 });
	assert.equal(status.queue.ready, 1);
	assert(status.changes.preview < status.occupancy.tokens);
	assert(status.changes.key);
	assert.doesNotMatch(JSON.stringify(status), /private.invalid|sample 1/);
	for (let i=0;i<4;i++) assert.deepEqual(f.rt.status(f.host), status);
	assert.match(f.rt.info(f.host), /1 ready.*1 protected/);
	assert.deepEqual(inspectJournal(f.path), before);
	queue(3);
	assert.equal(f.rt.flush(f.host, status.changes.key).ok, false);
	const next = f.rt.status(f.host);
	assert.equal(next.queue.ready, 2);
	assert.equal(f.rt.flush(f.host, next.changes.key).ok, true);
	const after = f.rt.status(f.host);
	assert.equal(after.occupancy.tokens, next.changes.preview);
	assert.equal(after.queue.ready, 0);
	assert.equal(after.queue.waiting.protected, 1);
	assert.equal(after.changes.key, undefined);
	assert.match(contextSummary(after, f.config()), /0 ready · 1 protected/);
});

test("preview on a legacy Session validates without migration; approved changes still use SQLite", t => {
	const f = session(t);
	for (let i=0;i<6;i++) f.add("assistant", "archived message " + i);
	const identity = { ...f.host.session(), agentDir: f.agentDir };
	const old = storePathFor(identity);
	mkdirSync(dirname(old), { recursive: true });
	const seed = [makeHeader(identity, "1", "test"), { type:"reduce", op:"queue", id:"q", timestamp:"t",
		atHostEntryId:"e2", targets:[{ kind:"message", entryId:"e1" }] }].map(x=>JSON.stringify(x)+"\n").join("");
	writeFileSync(old,seed);
	const status = f.rt.status(f.host);
	assert.equal(status.queue.ready,1);
	assert(status.changes.key);
	assert.match(f.rt.info(f.host), /1 ready/);
	assert(!existsSync(f.path) && !existsSync(f.path + ".owner"));
	assert.equal(f.rt.flush(f.host,status.changes.key).ok,true);
	assert(existsSync(f.path));
	assert.equal(readFileSync(old,"utf8"),seed);
	assert.equal(f.rt.status(f.host).queue.count,0);
});

test("reopened inspection validates the Session without claiming its writer, and rechecks the version on apply", t => {
	const f = session(t);
	for (let i = 1; i <= 6; i++) f.add("assistant", "example " + i);
	f.rt.reduce([{ kind: "message", ordinal: 1 }], "user", f.host);
	f.reset();
	const identity = { ...f.host.session(), agentDir: f.agentDir };
	assert.throws(() => f.rt.status({ ...f.host, session: () => ({...identity, cwd:"unrelated"}) }), /identity/);
	const status = f.rt.status(f.host);
	assert.equal(status.queue.ready, 1);
	assert.match(f.rt.info(f.host), /1 ready/);
	const journal = new SessionJournal(identity, "1");
	try {
		journal.append([{ type:"reduce", op:"queue", id:"new", timestamp:"t", atHostEntryId:"e6",
			targets:[{ kind:"message", entryId:"e2" }] }]);
		assert.throws(() => f.rt.flush(f.host, status.changes.key), /locked|busy/);
	} finally {
		journal.close();
	}
	assert.equal(f.rt.flush(f.host, status.changes.key).ok, false);
	assert.equal(f.rt.status(f.host).queue.ready, 2);
});

test("composition attributes native argument bodies and result frames once, even across a model change", t => {
	const f = session(t);
	const google = {provider:"AnyRouter",model:"gemini-4-neon",api:"google-generative-ai"};
	f.host.feedbackModel = google;
	f.add("user","go");
	f.add("assistant","",{ ...google,stopReason:"toolUse",content:[
		{ type:"thinking", thinking:"ab", thinkingSignature:"QUJD" },
		{ type:"toolCall", name:"write", id:"call", thoughtSignature:"QUJD", arguments:{ data:"x".repeat(5000) } },
	]});
	f.add("toolResult","wrote file ".repeat(100),{toolName:"write",toolCallId:"call"});
	const before = f.rt.status(f.host);
	assert(before.meter.components.arguments > 1000);
	assert(before.meter.components.results > 250);
	assert.equal(Object.values(before.meter.components).reduce((a,b)=>a+b,0),before.meter.material);
	f.host.feedbackModel = { ...google, model:"gemini-4-carbon" };
	const next = f.rt.status(f.host);
	assert.equal(next.meter.foreignSteps,1);
	assert.equal(next.meter.components.reasoning,0);
	assert.equal(next.meter.components.arguments,before.meter.components.arguments);
	assert.equal(next.meter.components.results,before.meter.components.results);
});

test("links work across a resize; disabled profiles and blocked routes do not suggest an unsafe action", t => {
	const f = session(t);
	f.add("user","sample");
	const status = f.rt.status(f.host);
	const config = f.config();
	const model = workbench.workbenchPanel(config,status);
	let panel = new DynamitePanel({ ...model, theme:{fg:(_,s)=>s},keybindings:{getKeys:()=>["key"],
		matches:(s,k)=>k==="tui.select."+s},requestRender(){},done:assert.fail });
	panel.render(52);
	panel.handleInput("down");
	assert.equal(panel.getState().fieldId, "cleanupGoal");
	panel.handleInput("down");
	panel.handleInput("confirm");
	assert.equal(panel.getState().categoryId,"changes");
	assert.match(panel.render(100).join("\n"),/Ready now/);
	const paused = workbench.workbenchPanel(config,status,undefined,"Paused · MEDIA · /ctx-check");
	assert.match(paused.categories[0].rows[0].currentValue,/Paused.*ctx-check/);
	assert(!paused.categories.flatMap(c=>c.rows).some(row=>row.id==="triggerNow"));
	const disabled = workbench.workbenchPanel({...config,enabled:false},status);
	assert(!disabled.categories.some(c=>c.id==="changes"));
	assert.match(disabled.subtitle,/Disabled/);
});

test("route view distinguishes protocol, model identity, image working estimate and send reserve", t => {
	const f = session(t);
	const status = f.rt.status(f.host);
	const route = { ...f.host.feedbackModel, contextWindow: 1048576, maxTokens: 65536, baseUrl: f.host.endpoint };
	const rows = routeCategory(f.config(), route, f.agentDir, status).rows;
	const values = Object.fromEntries(rows.map(row => [row.id, row.currentValue]));
	assert.equal(values.routeApi, "anthropic-messages");
	assert.equal(values.routeModel, route.model);
	assert.match(values.routeIdentity, /gemini-4-neon.*alias/i);
	assert.match(values.imageSizing, /1,120/);
	assert.match(values.imageReserveTokens, /8,192/);
	assert.match(values.routeText, /ctx-tokenizer/);
	assert(!values.reasoningReplay);
	assert.doesNotMatch(JSON.stringify(rows), /private.invalid/);
});

test("empty, waiting and non-reduce batches have distinct next actions and explain the last run", t => {
	const f = session(t);
	const status = f.rt.status(f.host);
	const config = f.config();
	const pages = () => Object.fromEntries(workbench.workbenchPanel(config, status).categories.map(page => [
		page.id, Object.fromEntries(page.rows.map(row => [row.id, row])),
	]));
	const empty = pages();
	assert.equal(empty.changes.triggerNow, undefined);
	assert.equal(empty.changes.lastRun, undefined);
	assert.equal(empty.changes.reduceMessages.kind, "action");
	assert.equal(empty.settings.resetDefaults.kind, "action");
	status.queue = { count: 26, tokens: 0, ready: 0, waiting: { protected: 26 } };
	assert.match(pages().session["go-changes"].description, /No action/);
	status.changes.blocks = 1;
	status.changes.pairs = 2;
	status.changes.preview = 850;
	status.changes.key = "key";
	status.lastRun = { outcome: "failed", input: 120, output: 11, stepRange: "3-7" };
	status.lastFailure = true;
	const active = pages();
	assert.equal(active.changes.triggerNow.kind, "action");
	assert.match(active.changes.lastRun.currentValue, /failed.*3-7/);
	assert.match(active.changes.lastFailure.currentValue, /ctx-info --full/);
	for (const text of [contextSummary(status, config), active.session.more.currentValue]) {
		assert.match(text, /1 summar.*2 pair/);
	}
});

test("target is one atomic choice; preview and cancellation keep the file byte-identical", async t => {
	const f = session(t);
	const config = f.config(), path = configPath(f.agentDir);
	const original = readFileSync(path, "utf8");
	assert.equal(panelRows(config).filter(r => r.id === "workingTarget").length, 1);
	const route = { ...f.host.feedbackModel, contextWindow: 1048576 };
	const pick = async (yes, current = () => route) => {
		const ui = {
			select: async (title, options) => {
				if (title === "Cleanup trigger") return options.find(o=>o.startsWith("75%"));
				assert.equal(readFileSync(path, "utf8"), original);
				assert.match(title, /786,432/);
				assert.match(title, /476,633 below trigger/);
				assert.match(title, /Pi profile/);
				return yes ? options[1] : undefined;
			},
		};
		return workbench.editTarget(ui, f.agentDir, config, route, current, 309799);
	};
	await pick(false);
	await assert.rejects(pick(true, () => ({ ...route, provider: "other" })), /changed/);
	assert.equal(readFileSync(path,"utf8"), original);
	await pick(true);
	assert.deepEqual(f.config().threshold, { mode:"percentage", percentage:75 });
	assert.equal(applyPanelChange(config, "workingTarget", "225k").threshold.tokens, 225000);
	assert.throws(()=>applyPanelChange(config, "workingTarget", "81%"));
	const ui = {select:async (title, options) => {
		if (title==="Cleanup trigger") return options.find(o=>o.startsWith("200k"));
		writeConfig(f.agentDir,{...f.config(),enabled:false});
		return options[1];
	}};
	await assert.rejects(workbench.editTarget(ui,f.agentDir,f.config(),route,()=>route),/changed/);
	assert.equal(f.config().enabled,false);
});
