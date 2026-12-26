// Opt-in integration: node tests/wire/protocol-ws.mjs <pi-model-config checkout>
// Uses the peer's actual extension and WebSocket implementation; loopback only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { respond } from "./provider.mjs";

const root = resolve(import.meta.dirname, "../..");
const peer = resolve(process.argv[2]);
const { WebSocketServer } = createRequire(join(peer, "package.json"))("ws");
const api = "oai-responses-ws";
const model = "gpt-6.3-astra";

test("real Pi + pi-model-config: cached continuation, cleanup, global switch, reopen and HTTP fallback", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "dy-ws-"));
	const agent = join(cwd, "agent"), session = join(cwd, "session.jsonl");
	const frames = [], posts = [], notices = [];
	let fallback = false, child;
	const usage = { total: 2000, hit: 0 };
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		posts.push(JSON.parse(body));
		res.writeHead(200, { "content-type": "text/event-stream" });
		respond(res, 100 + posts.length, undefined, usage);
	});
	const ws = new WebSocketServer({ server, verifyClient(_info, done) { done(!fallback, 404); } });
	ws.on("connection", socket => socket.on("message", bytes => {
		const n = frames.push(JSON.parse(bytes.toString()));
		respond({
			write(line) { socket.send(line.split("data: ")[1].trim()); },
			end() {},
		}, n, undefined, usage);
	}));
	t.after(async () => {
		if (child?.exitCode === null) { child.kill(); await once(child, "close"); }
		for (const socket of ws.clients) socket.terminate();
		ws.close();
		server.close();
		rmSync(cwd, { recursive:true, force:true });
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const local = "http://127.0.0.1:" + server.address().port + "/v1";
	mkdirSync(join(agent, "dynamite"), {recursive:true});
	const json = (name, value) => writeFileSync(join(agent, name), JSON.stringify(value));
	json("models.json", { providers: { fixture: { api, apiKey:"test", baseUrl:local,
		models:[{id:model,contextWindow:272000,maxTokens:128000,reasoning:true, compat:{
			supportsMidConvoSystemMessages:true, supportsAdditionalTools:true, supportsToolSearch:true,
			supportsMidConvoEffort:false, supportsStrictMode:true, supportsOpenAIGrammarTools:true,
			supportsExplicitPromptCacheMode:true,
		}}] } } });
	json("settings.json", { packages:[peer, process.env.DY_TEST_PACKAGE || root], transport:"websocket-cached",
		compaction:{enabled:false}, retry:{enabled:false}, lastChangelogVersion:"1.10.0" });
	json("dynamite/config.json", { autoCompress:false, protectedTail:{steps:2,tokens:1} });
	writeFileSync(join(cwd, "local.mjs"), `import net from 'node:net';
	const connect = net.Socket.prototype.connect;
	net.Socket.prototype.connect = function(...args) {
		const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
		if(opts.host !== '127.0.0.1') throw Error('non-test socket');
		return connect.apply(this,args);
	};`);
	async function open() {
		const env = { HOME:cwd, USERPROFILE:cwd, LOCALAPPDATA:cwd, APPDATA:cwd, PI_OFFLINE:"1", DO_NOT_TRACK:"1" };
		for (const k of ["PATH","PATHEXT","SystemRoot","WINDIR","COMSPEC","TEMP","TMP"]) env[k] = process.env[k];
		child = spawn(process.execPath, ["--import","./local.mjs", join(root,"node_modules/@earendil-works/pi-coding-agent/dist/cli.js"),
			"--offline","--agent-dir",agent,"--no-mcp","--no-approve","--no-skills","--no-context-files",
			"--model","fixture/"+model,"--session",session,"--mode","rpc"], {cwd,env,timeout:25000});
		let stderr = "";
		child.stderr.on("data", bytes => stderr += bytes);
		const events = createInterface({input:child.stdout})[Symbol.asyncIterator]();
		return async (message, pattern) => {
			child.stdin.write(JSON.stringify({ id:message, type:"prompt", message }) + "\n");
			for (;;) {
				const raw = await events.next();
				assert(!raw.done, JSON.stringify({message,stderr,notices}));
				const e = JSON.parse(raw.value);
				if (e.type === "extension_error" || e.success === false) throw Error(JSON.stringify(e));
				if (e.type === "message_end" && e.message.errorMessage) notices.push(e.message.errorMessage);
				if (e.method === "notify") notices.push(e.message);
				if (pattern && e.type === "response" && e.command === "prompt" && e.id === message)
					assert.fail("Missing notice for " + message + ": " + notices.at(-1));
				if (pattern ? e.method === "notify" && pattern.test(e.message) : e.type === "agent_end") return;
			}
		};
	}
	async function close() {
		await delay(500);
		const exit = once(child,"close");
		child.stdin.end();
		assert.equal((await exit)[0], 0);
	}
	let prompt = await open();
	await prompt("one");
	assert.equal(frames.length, 1, JSON.stringify(notices));
	await prompt("two");
	await prompt("/ctx-info", /Last request: template checked/);
	assert.equal(frames.length, 2, JSON.stringify(notices));
	assert.equal(frames[0].type, "response.create");
	const tools = body => body.input.filter(item => item.type === "additional_tools");
	assert(tools(frames[0])[0]?.tools.length > 0, "first request must carry inline tools");
	assert.equal(frames[1].previous_response_id, "resp_1");
	assert.equal(frames[1].input.length, 1);
	await prompt("three");
	await prompt("four");
	await prompt("/ctx-reduce #2", /accepted|queued/i);
	await prompt("/ctx-flush", /applied/i);
	await prompt("after cleanup");
	assert.equal(frames.at(-1).previous_response_id, undefined);
	assert.match(JSON.stringify(frames.at(-1).input), /#2 omitted/);
	assert.deepEqual(tools(frames.at(-1)), tools(frames[0]));
	await prompt("/ctx-protocol anthropic-messages", /Saved:.*anthropic-messages/);
	await prompt("held");
	await prompt("/ctx-check", /Last request: mismatch.*input.*ctx-protocol openai-responses/);
	assert.equal(frames.length, 5);
	assert.match(notices.join("\n"), /ctx-protocol openai-responses/);
	await prompt("/ctx-protocol openai-responses", /Saved:.*openai-responses/);
	await prompt("/ctx-info", /User override/);
	assert.doesNotMatch(notices.at(-1), /Last request: mismatch/);
	await close();
	fallback = true;
	prompt = await open();
	await prompt("/ctx-protocol", /User override/);
	await prompt("/ctx-continue");
	assert.equal(posts.length, 1, JSON.stringify(notices));
	assert.equal(posts[0].previous_response_id, undefined);
	assert.deepEqual(tools(posts[0]), tools(frames[0]));
	assert.equal(JSON.stringify(posts[0].input).split("held").length, 2);
	await prompt("/ctx-protocol auto", /Built-in/);
	await prompt("last");
	assert.equal(posts.length, 2);
	assert.equal(notices.filter(s => s.startsWith("Protocol: ")).length, 1);
	await close();
	assert.match(readFileSync(session,"utf8"), /"api":"oai-responses-ws"/);
});
