import test from "node:test";
import assert from "node:assert/strict";
import { rmSync, readFileSync, writeFileSync } from "node:fs";
import { fixture } from "./fixture-session.mjs";
import { routePolicy } from "../src/admission.ts";
import { configPath, readConfig, writeConfig, writeProtocolTemplate } from "../src/config.ts";
import { sizingFor } from "../src/occupancy.ts";
import { native, signedGptStep } from "../src/reasoning.ts";

import { resolveProtocol, templates } from "../src/protocol.ts";
import { protocolNotice, registerProtocol } from "../src/protocol-settings.ts";

test("specific name tokens win over model families, conflicts remain unknown", () => {
	for (const [api, expected] of Object.entries({
		"custom-codex-responses-ws":"openai-codex-responses", "OAI.RESPONSES_ws":responses,
		"gemini-anthropic-messages-ws":anthropic, "claude-messages":anthropic, "foo-anthropic":anthropic,
		"my-chat-completions":chat, "vendor-generateContent":"google-generative-ai", "claude-ws":undefined,
		"responses-messages":undefined, "notresponses":undefined, "openai":undefined,
	})) assert.equal(resolveProtocol(api).template, expected, api);
	assert.equal(resolveProtocol(ws).source, "Built-in");
	assert.equal(resolveProtocol(ws, { [ws]:chat }).template, chat);
	for (const template of templates) assert.equal(resolveProtocol(template).source, "Native");
});

test("one global command, fresh reads, shared notice claim, no mutation for invalid commands", async t => {
	const f = session(t);
	const commands = new Map();
	const notices = [];
	const pi = { registerCommand(name, cmd){ commands.set(name,cmd); } };
	const ui = { notify(s){notices.push(s);} };
	const api = "vendor-messages";
	const ctx = { mode:"tui", model:{ api }, ui };
	const command = () => {
		registerProtocol(pi, f.agentDir, (c,s) => c.ui.notify(s));
		return commands.get("ctx-protocol");
	};
	const a=command(), b=command();
	const first=protocolNotice(f.agentDir), second=protocolNotice(f.agentDir);
	assert.match(first(api), /vendor-messages.*anthropic-messages.*ctx-protocol/);
	assert.equal(second(api), undefined);
	assert.equal(first(responses), undefined);
	assert.equal(second("new-responses", { "new-responses":chat }), undefined);
	assert(a.getArgumentCompletions("vendor-messages openai-r").some(c=>c.value==="vendor-messages openai-responses"));
	const path=configPath(f.agentDir);
	const before=readFileSync(path,"utf8");
	for(const args of ["--help","chat","--session "+chat,"--local "+api+" "+chat,"__proto__ "+chat,"list",""]) {
		await a.handler(args,ctx);
		assert.equal(readFileSync(path,"utf8"),before);
	}
	await a.handler(chat,ctx);
	await b.handler("",ctx);
	assert.match(notices.at(-1), /vendor-messages.*openai-completions.*User override.*Global/);
	await b.handler(ws+" "+responses,ctx);
	assert.deepEqual(readConfig(f.agentDir).config.protocolTemplates,{ [ws]:responses,[api]:chat });
	await b.handler("auto",ctx);
	assert.deepEqual(readConfig(f.agentDir).config.protocolTemplates,{ [ws]:responses });
	await b.handler("list",ctx);
	assert.match(notices.at(-1), /vendor-messages.*anthropic-messages.*Auto/);
	await a.handler(ws+" auto",ctx);
	assert.equal(readConfig(f.agentDir).config.protocolTemplates, undefined);
	writeFileSync(path, "{broken");
	await a.handler(chat, ctx);
	assert.equal(readFileSync(path, "utf8"), "{broken");
	assert.match(notices.at(-1),/config/);
});

const ws = "oai-responses-ws";
const responses = "openai-responses";
const anthropic = "anthropic-messages";
const chat = "openai-completions";
const route = api => ({ api, provider: "custom", model: "gpt-6.3-astra", contextWindow: 128000, maxTokens: 8192 });
const payload = { model: route(ws).model, input: [{ role: "user", content: "hello" }] };
function session(t, api = ws) {
	const f = fixture();
	t.after(() => { f.rt.shutdown(); rmSync(f.agentDir, { recursive: true, force: true }); });
	f.host.feedbackModel = route(api);
	f.add("user", "hello");
	return f;
}

test("WS uses Responses while keeping route identity, token profile, and signature origin", t => {
	const f = session(t);
	const r = route(ws);
	const p = routePolicy({ tokenProfiles: [ { ...route(responses), hardInputTokens: 1 }, { ...r, hardInputTokens: 8000 } ] }, r);
	assert.equal(p.block, undefined);
	assert.equal(p.profile.hardInputTokens, 8000);
	assert.equal(native({ role:"assistant", ...route(responses) }, r), false);
	assert(signedGptStep({ ...r, role:"assistant", stopReason:"toolUse", content:[
		{ type:"thinking", thinkingSignature:JSON.stringify({type:"reasoning", id:"rs_1", encrypted_content:"abc"}) },
		{ type:"toolCall", name:"read" },
	] }));
	f.project();
	assert.deepEqual(f.rt.admit(f.host, payload, r), payload);
	assert.match(f.rt.info(f.host), /oai-responses-ws.*openai-responses/);
});

test("template switches isolate calibration, freeze the in-flight projection and reload on the next turn", t => {
	const api = "private-responses";
	const f = session(t, api);
	const a = sizingFor(f.cfg, f.host, f.agentDir);
	f.project();
	writeConfig(f.agentDir, { ...f.cfg, protocolTemplates: { [api]: anthropic } });
	const config = readConfig(f.agentDir).config;
	assert.notEqual(sizingFor(config, f.host, f.agentDir, a).scope, a.scope);
	assert.throws(() => f.rt.admit(f.host, payload, route(api)), /changed/i);
	f.reset();
	f.project();
	assert.throws(() => f.rt.admit(f.host, payload, route(api)), /ctx-protocol openai-responses/);
	f.project();
	assert(f.rt.admit(f.host, {model:payload.model,messages:payload.input}, route(api)));
});

test("contended global updates never remove another writer's stage, or drop unrelated keys", t => {
	const f = session(t);
	const path = configPath(f.agentDir);
	writeFileSync(path, JSON.stringify({other:123, protocolTemplates:{ existing:chat }}));
	writeFileSync(path + ".writing", "busy");
	assert.throws(() => writeProtocolTemplate(f.agentDir, ws, responses), { code:"EEXIST" });
	assert.equal(readFileSync(path + ".writing", "utf8"), "busy");
	rmSync(path + ".writing");
	writeProtocolTemplate(f.agentDir, ws, responses);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {other:123, protocolTemplates:{ existing:chat, [ws]:responses }});
});

test("an invalid mapping is isolated to its API and can be repaired without losing other settings", t => {
	const f = session(t);
	const path = configPath(f.agentDir);
	const raw = { other: { setting:123 }, protocolTemplates:{ [ws]:"typo", valid:anthropic } };
	writeFileSync(path, JSON.stringify(raw));
	const { config } = readConfig(f.agentDir);
	assert.equal(routePolicy(config, route(ws)).block.code, "PROFILE");
	assert.equal(routePolicy(config, route("valid")).block, undefined);
	assert.equal(routePolicy(config, route(chat)).block, undefined);
	writeProtocolTemplate(f.agentDir, ws, "auto");
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {other:raw.other, protocolTemplates:{valid:anthropic}});
});

test("custom Responses controls require Pi shapes and a complete client search pair", t => {
	const f = session(t);
	const tool = {type:"function", name:"read", parameters:{type:"object",properties:{}}};
	const add = {type:"additional_tools", role:"developer", tools:[tool]};
	const search = {type:"tool_search_call", execution:"client", status:"completed", call_id:"a", arguments:{query:"read",limit:1}};
	const result = {type:"tool_search_output", execution:"client", status:"completed", call_id:"a", tools:[tool]};
	const update = {type:"configuration_update", reasoning:{effort:"high"}};
	const admit = (...rows) => {
		f.project();
		return f.rt.admit(f.host, { ...payload, input:[...payload.input, ...rows] }, route(ws));
	};
	for (const [rows, reason] of [
		[[{...add, tools:[]}], /input\[1\].*additional_tools/],
		[[{...add, role:"user"}], /input\[1\].*additional_tools/],
		[[{...add, tools:[{ type:"function", function:{name:"chat"} }]}], /input\[1\].*additional_tools/],
		[[{...update, reasoning:{}}], /input\[1\].*configuration_update/],
		[[{...update, content:"SENSITIVE"}], /input\[1\].*configuration_update/],
		[[search], /input\[1\].*tool_search_call/],
		[[result], /input\[1\].*tool_search_output/],
		[[search, {...result, call_id:"b"}], /input\[2\].*tool_search_output/],
		[[search, update, result], /input\[1\].*tool_search_call/],
		[[search, {...result, execution:"server"}], /input\[2\].*tool_search_output/],
		[[{...search, status:"in_progress"}, result], /input\[1\].*tool_search_call/],
		[[{role:"user", content:[{type:"future_media", text:"SENSITIVE"}]}], /input\[1\]\.content\[0\]\.type.*future_media/],
		[[{type:"future_control", content:"SENSITIVE"}], /input\[1\]\.type.*future_control/],
		[[{type:"SENSITIVE\nNOT A TYPE"}], /input\[1\]\.type/],
	]) {
		assert.throws(() => admit(...rows), error => error.code === "PROTOCOL" &&
			reason.test(error.message) && !error.message.includes("SENSITIVE"), reason.source);
	}
	f.project();
	assert.throws(() => f.rt.admit(f.host, { ...payload, input:[add, search, result, update] }, route(ws)),
		e => e.code === "PROTOCOL" && /only control/.test(e.message));
	assert.throws(() => admit(search, result, {type:"item_reference",id:"remote"}), {code:"HISTORY"});
	assert.throws(() => admit(search, result, {type:"function_call_output", call_id:"a", output:"fake"}), /pair|mapping/i);
});

test("a name or override cannot bypass actual shape and server-history checks", t => {
	for (const [api, body] of [
		["private-responses", { messages:payload.input }],
		["private-responses", { input:payload.input, contents:[] }],
		["private-responses", { input:[{unrelated:true}] }],
		["private-responses", { input:[{role:"user", content:[{ type:"tool_result" }]}] }],
		["private-messages", { messages:payload.input,tools:[{type:"function",function:{name:"read"}}] }],
		["private-chat-completions", { messages:payload.input,tools:[{name:"read",input_schema:{}}] }],
		["private-messages", { messages:[{role:"tool",tool_call_id:"x",content:"text"}] }],
		["private-chat-completions", { messages:[{role:"user",content:[{type:"tool_result",tool_use_id:"x"}]}] }],
		[ws, { input:payload.input, previous_response_id:"r" }],
		["custom", { messages:payload.input }],
		["messages-responses", { input:payload.input }],
	]) {
		const f = session(t, api);
		f.project();
		assert.throws(() => f.rt.admit(f.host, {model:payload.model,...body}, route(api)),
			e => /ctx-protocol|server-side history/.test(e.message), api);
	}
});
