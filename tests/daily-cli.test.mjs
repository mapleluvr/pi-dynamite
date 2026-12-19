// Native Pi, no personal profile. Provider, user and tool inputs are local fixtures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { extname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { start, respond, chat as chatReply } from "./wire/provider.mjs";
import { protocolFixture } from "./wire/protocol-fixture.mjs";
import { inspectJournal, journalPath } from "../src/journal.ts";
import { assetFor } from "../src/tokenizer-families.ts";

const root = resolve(import.meta.dirname, "..");
const pkg = process.env.DY_TEST_PACKAGE || root;
const responses = "openai-responses",
	chat = "openai-completions";
const image = ["read", { path: "shot.png" }];
const read = ["read", { path: "source.txt" }];

async function setup(t, api, actions, native = false, tour = [], syntheticUsage = true) {
	const cwd = mkdtempSync(join(tmpdir(), "dy-native-"));
	const agent = join(cwd, "agent"),
		sessions = join(cwd, "sessions"),
		session = join(sessions, "active.jsonl");
	const transport = protocolFixture(api);
	const codemode = actions.some(a => a?.[0] === "codemode");
	const service = await start({
		actions,
		reply: tour.length
			? (res, n, call, usage) => {
					const step = tour[n - 1];
					const reply = protocolFixture(step)?.reply ?? (step === chat ? chatReply : respond);
					reply(res, n, call, usage, true);
				}
			: transport?.reply,
		encrypted: api === responses,
		syntheticUsage,
		observe(body) {
			const history = JSON.stringify(body.input ?? body.messages ?? body.contents);
			return {
				model: body.model,
				maxOutput: body.max_output_tokens ?? body.max_tokens ?? body.max_completion_tokens,
				inputHash: createHash("sha256").update(history).digest("hex"),
				resultSizes: Array.from(history.matchAll(/\[text (~?\d+) tok\]/g), match => match[1]),
				layout: body.contents ? "contents" : body.input ? "input" : body.messages ? "messages" : undefined,
				readResults: history.split("SOURCE_572").length - 1,
				lastRole: (body.input ?? body.messages ?? body.contents ?? []).at(-1)?.role,
				latestAfterNote: history.lastIndexOf("LOCAL_ONLY_572") > history.lastIndexOf(" · Agent note · "),
				notes: (history.match(/ · Agent note · /g) ?? []).length,
				noteRole: (body.input ?? body.messages ?? body.contents ?? []).find?.(m => JSON.stringify(m.content ?? m.parts ?? "").includes(" · Agent note · "))?.role,
				folded: history.includes("completed tools #2"),
				handoffFolded: history.includes("completed tools #6:"),
				phase: history.includes("[Compaction:1]"),
				merged: history.includes("[Compaction:2]"),
				callAddresses: (history.match(/\[#\d+\] \[call #\d+\]/g) ?? []).length,
				bareAddress: /"\[#\d+\] *"/.test(history),
				copies: history.split("TASK_572").length - 1,
				retryText: history.includes("Retrying."),
				reasoning: history.includes("opaque-"),
				replay: body.reasoning?.context,
				items: body.input?.filter?.(p => p.type === "reasoning").map(p => p.id),
				image: history.includes("data:image/") || history.includes("iVBORw0KGgoAAA"),
				signed: history.includes("Zml4dHVyZQ==") || history.includes("opaque-"),
				googleCalls: body.contents?.flatMap(row => row.parts.filter(p => p.functionCall)
					.map(p => [p.functionCall.id, p.functionCall.name, p.thoughtSignature])),
				prompt: JSON.stringify(body.system ?? body.systemInstruction ?? body.input ?? "").length,
				result: history.includes("SOURCE_572"),
				archive: history.includes("PAST_572"),
				cut: history.includes("<earlier-history>"),
				foreignTail: history.includes("RETAINED_572"),
				reread: history.includes("FOSSIL_572"),
				withdrawn: history.includes("withdrew the pending task"),
				dig: body.tools?.some((tool) => (tool.name ?? tool.function?.name) === "ctx_dig"),
			};
		},
	});
	let child;
	t.after(async () => {
		if (child && child.exitCode === null && !child.signalCode) {
			child.kill();
			await once(child, "close").catch(() => {});
		}
		service.stop();
		rmSync(cwd, { recursive: true, force: true });
	});
	mkdirSync(join(agent, "dynamite"), { recursive: true });
	mkdirSync(sessions);
	const provider = native ? "openai" : "localtest",
		model = transport?.model ?? "gpt-6.3-astra";
	const profile = (extras, policy = {}) =>
		writeFileSync(
			join(agent, "dynamite/config.json"),
			JSON.stringify({ ...policy, tokenProfiles: [{ api, provider, model, ...extras }] }),
		);
	writeFileSync(
		join(cwd, "shot.png"),
		Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
			"base64",
		),
	);
	writeFileSync(join(cwd, "source.txt"), "SOURCE_572");
	writeFileSync(
		join(agent, "settings.json"),
		JSON.stringify({
			packages: [pkg],
			...(codemode ? { defaultTools: ["read", "write", "codemode", "ctx_write", "ctx_reduce", "ctx_expand"] } : {}),
			transport: "sse",
			compaction: { enabled: false },
			retry: { enabled: false },
			lastChangelogVersion: "1.10.0",
		}),
	);
	writeFileSync(
		join(agent, "models.json"),
		JSON.stringify({
			providers: {
				[provider]: {
					api,
					apiKey: transport?.key ?? "fixture-only",
					baseUrl: native ? "https://api.openai.com/v1" : service.url,
					models: [
						{ id: model, reasoning: true, input: ["text", "image"], contextWindow: 272000, maxTokens: 128000 },
						{ id: "gpt-4o", input: ["text", "image"], contextWindow: 128000, maxTokens: 16384 },
					],
				},
			},
		}),
	);
	const env = {
		HOME: cwd,
		USERPROFILE: cwd,
		LOCALAPPDATA: join(cwd, "local"),
		APPDATA: join(cwd, "app"),
		PI_OFFLINE: "1",
		DO_NOT_TRACK: "1",
	};
	for (const k of ["PATH", "PATHEXT", "SystemRoot", "WINDIR", "COMSPEC", "TEMP", "TMP"]) env[k] = process.env[k];
	// Exercise the stock route policy without contacting an external provider.
	writeFileSync(
		join(cwd, "local.mjs"),
		`import net from 'node:net';
	const connect = net.Socket.prototype.connect;
	net.Socket.prototype.connect = function(...args) {
		const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
		if (opts.host !== '127.0.0.1') throw Error('non-test socket');
		return connect.apply(this,args);
	};
	`,
	);
	writeFileSync(
		join(cwd, "insert.ts"),
		`import {existsSync} from 'node:fs';
	const local = globalThis.fetch;
	globalThis.fetch=(input,options)=>{
		const url=new URL(input.url ?? input);
		if(url.origin==='https://api.openai.com') return local(${JSON.stringify(new URL(service.url).origin)}+url.pathname,options);
		if(url.hostname!=='127.0.0.1')throw Error('non-test fetch');
		return local(input,options);
	};
	export default function(pi){
		pi.on('agent_end',()=>{if(existsSync('footer')) pi.appendEntry("fixture:summary",{count:1})});
		pi.on('before_agent_start',e=>{
		if(existsSync('insert') && e.messageType==='custom')return {message:{customType:'intercom',content:'UNRELATED',display:false}};
	})}`,
	);
	const tourRoute = (api) => ({ provider: "tour-" + api, model: protocolFixture(api)?.model ?? "gpt-4o", api });
	if (tour.length) {
		const settings = join(agent, "models.json");
		const catalog = JSON.parse(readFileSync(settings, "utf8"));
		for (const step of new Set(tour.slice(1))) {
			const route = tourRoute(step);
			catalog.providers[route.provider] = {
				api: step,
				apiKey: protocolFixture(step)?.key ?? "fixture-only",
				baseUrl: service.url,
				models: [
					{
						id: route.model,
						reasoning: true,
						input: ["text", "image"],
						contextWindow: 272000,
						maxTokens: 128000,
					},
				],
			};
		}
		writeFileSync(settings, JSON.stringify(catalog));
	}
	const launch = (...args) =>
		spawn(
			process.execPath,
			[
				"--import",
				"./local.mjs",
				join(root, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js"),
				"--offline",
				"--agent-dir",
				agent,
				"--no-mcp",
				"--no-approve",
				"--no-skills",
				"--no-context-files",
				...(codemode ? ["-e", "builtin:codemode"] : []),
				"--model",
				provider + "/" + model,
				"--session-dir",
				sessions,
				"--session",
				session,
				"-e",
				join(cwd, "insert.ts"),
				...args,
			],
			{ env, cwd, timeout: 35000 },
		);
	async function open() {
		child = launch("--mode", "rpc");
		let stderr = "";
		child.stderr.on("data", (s) => (stderr += s));
		const events = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
		const notices = [];
		async function until(done) {
			for (;;) {
				const raw = await events.next();
				assert(!raw.done, JSON.stringify({ stderr, notices }));
				const e = JSON.parse(raw.value);
				if (e.method === "notify") notices.push(e.message);
				if (e.type === "message_end" && e.message.errorMessage)
					notices.push(e.message.errorMessage.slice(0, 400));
				if (e.type === "extension_error" || e.success === false) throw Error(JSON.stringify(e));
				if (done(e)) return e;
			}
		}
		const send = (type, message) => child.stdin.write(JSON.stringify({ type, message }) + "\n");
		send("get_commands");
		const commands = (await until((e) => e.command === "get_commands")).data.commands;
		assert(
			commands.some((c) => c.name === "ctx-continue"),
			stderr,
		);
		assert.doesNotMatch(stderr, /Host-provided extension packages/);
		return {
			notices,
			async settings(picks) {
				send("prompt", "/dynamite");
				for (const [label, pick] of picks) {
					const dialog = await until(e => e.method === "select" || e.method === "input");
					if (label instanceof RegExp) assert.match(dialog.title, label);
					else assert.equal(dialog.title, label);
					const value = pick?.(dialog.options);
					child.stdin.write(JSON.stringify({
						type: "extension_ui_response", id: dialog.id,
						...(value === undefined ? { cancelled: true } : { value }),
					}) + "\n");
				}
				await until(e => e.type === "response" && e.command === "prompt");
			},
			async changeApi(step) {
				const route = tourRoute(step);
				await this.select(route.model, route.provider);
			},
			async select(modelId, selected = provider) {
				child.stdin.write(JSON.stringify({ type: "set_model", provider: selected, modelId }) + "\n");
				await until((e) => e.command === "set_model");
			},
			async prompt(message, notice) {
				send("prompt", message);
				await until((e) =>
					notice ? e.method === "notify" && e.message.includes(notice) : e.type === "agent_end",
				);
				service.check();
			},
			async nextRun() {
				await until(e => e.type === "agent_end");
				service.check();
			},
			async interrupt() {
				const closed = once(child, "close");
				assert(child.kill("SIGKILL"));
				await closed;
			},
			async close() {
				// Separate the Windows native RPC close race from request observations.
				await delay(500);
				child.stdin.end();
				assert.equal((await once(child, "close"))[0], 0, stderr);
			},
		};
	}
	const entries = () =>
		readFileSync(session, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
	const journal = () => inspectJournal(journalPath(agent, entries()[0].id));
	return { open, rows: service.rows, profile, cwd, sessions, entries, journal, launch };
}

test("Kimi: byte estimates allow ordinary work; installing the asset improves result sizing", async (t) => {
	const f = await setup(t, chat, [read, undefined, read, undefined]);
	const path = join(f.cwd, "agent", "models.json");
	const { providers } = JSON.parse(readFileSync(path, "utf8"));
	const window = 1048576;
	providers["kimi-coding"] = {
		...providers.localtest,
		models: [{ id: "k3", contextWindow: window, maxTokens: window }],
	};
	writeFileSync(path, JSON.stringify({ providers }));
	const pi = await f.open();
	await pi.select("k3", "kimi-coding");
	await pi.prompt("/ctx-check", "Calibration");
	assert.match(pi.notices.at(-1), /kimi_k3: asset missing/);
	writeFileSync(join(f.cwd, "source.txt"), "int x=314;你好!\\n".repeat(400));
	await pi.prompt("TASK_572");
	assert.equal(f.rows.length, 2, JSON.stringify(pi.notices));
	assert(!pi.notices.some(line => line.includes("[ENCODER/input]")));
	if (process.env.DY_TEST_TOKENIZERS) {
		installFixture(f, "kimi_k3");
		await pi.prompt("/ctx-check", "Calibration");
		assert.match(pi.notices.at(-1), /kimi_k3 \(provider alias\)/);
		await pi.prompt("Read the same file again.");
		assert.equal(f.rows.length, 4, JSON.stringify(pi.notices));
		for (const row of f.rows) {
			assert(row.maxOutput > 0 && row.maxOutput < window);
			assert.equal(row.copies, 1);
		}
		// The earlier estimate stays frozen when the vocabulary becomes available.
		assert.deepEqual(f.rows[1].resultSizes, ["~1500"]);
		assert.deepEqual(f.rows[3].resultSizes, ["~1500", "2801"]);
	}
	await pi.close();
});

// Optional integration fixtures: an isolated directory of pinned, hash-verified
// assets prepared by install-tokenizer.mjs. No network access in these tests.
function installFixture(f, family) {
	const asset = assetFor(family);
	const file = asset.sha256 + extname(asset.file ?? "tokenizer.json");
	const dir = join(f.cwd, "agent", "dynamite", "tokenizers");
	mkdirSync(dir, { recursive: true });
	copyFileSync(join(process.env.DY_TEST_TOKENIZERS, file), join(dir, file));
}

if (process.env.DY_TEST_TOKENIZERS) {
	for (const [provider, model, api] of [
		["localtest", "gemini-4-carbon", "google-generative-ai"],
		["AnyRouter", "gemini-4-neon-cc-format", "anthropic-messages"],
		["localtest", "gemini-4-neon", responses],
	]) test(api + ": Gemini 4 learns a new image budget from signed Pi requests and reopens with it", async t => {
		// 64 output + short result wrapper + one MEDIUM image per step.
		const f = await setup(t, api, Array(5).fill(image), false, [],
			n => ({ googleInput: 21500 + (n - 1) * 660, total: 21500 + (n - 1) * 660, hit: 0 }));
		const path = join(f.cwd, "agent", "models.json");
		const catalog = JSON.parse(readFileSync(path, "utf8"));
		catalog.providers[provider] = { ...catalog.providers.localtest, models: [
			...catalog.providers.localtest.models,
			{ id: model, input: ["text", "image"], reasoning: true, contextWindow: 1048576, maxTokens: 32768 },
		] };
		writeFileSync(path, JSON.stringify(catalog));
		// 640 × 480 monochrome PNG
		writeFileSync(join(f.cwd, "shot.png"), Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAoAAAAHgAQAAAAAdquFJAAAAPUlEQVR42u3BAQ0AAADCoPdPbQ43oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADgzwCX4AABS8wbSgAAAABJRU5ErkJggg==", "base64"));
		installFixture(f, "gemma4");
		const pi = await f.open();
		await pi.select(model, provider);
		await pi.prompt("TASK_572" + " test".repeat(20000));
		await pi.close();
		assert.equal(f.rows.length, 6, JSON.stringify(pi.notices));
		assert.ok(f.rows.slice(1).every(r => r.image && r.signed));
		const meters = f.journal().filter(r => r.type === "admission" && r.outcome === "sent").map(r => r.meter);
		assert.equal(meters.at(-1).gemini.media.tier, 560, JSON.stringify(meters));
		assert.ok(meters.every(m => m.calibration.raw));
		const again = await f.open();
		await again.select(model, provider);
		await again.prompt("/ctx-info --full", "adaptive occupancy");
		assert.match(again.notices.at(-1), /new image estimate: ~560/);
		await again.close();
		assert.equal(f.rows.length, 6);
	});

	for (const [provider, model, family, tokens] of [
		["proxy", "deepseek-flash", "deepseek_v4_1", "~3201"],
		["deepseek", "deepseek-v4-flash", "deepseek_v4_1", 3201],
		["openrouter", "deepseek/deepseek-v4-flash", "deepseek_v4", 3214],
		["google", "gemini-3.5-flash", "gemma4", 4000],
		["google", "gemini-4-neon", "gemma4", "~3880"],
		["moonshotai", "kimi-k3.1-pro", "kimi_k3", 2801],
	]) test(model + ": verified optional tokenizer appears in the actual tool result", async (t) => {
		const f = await setup(t, provider === "google" ? "google-generative-ai" : chat, [read]);
		const path = join(f.cwd, "agent", "models.json");
		const { providers } = JSON.parse(readFileSync(path, "utf8"));
		providers[provider] = {
			...providers.localtest,
			models: [{ id: model, contextWindow: 1048576, maxTokens: 32768 }],
		};
		writeFileSync(path, JSON.stringify({ providers }));
		// This string is one added token in V4.1 and fourteen in V4.
		const suffix = family.startsWith("deepseek") ? "<|place_holder_mm_span_0442|>" : "";
		writeFileSync(join(f.cwd, "source.txt"), "int x=314;你好!\\n".repeat(400) + suffix);
		installFixture(f, family);
		const pi = await f.open();
		await pi.select(model, provider);
		await pi.prompt("/ctx-check", "Calibration");
		if (model === "gemini-4-neon") {
			assert.match(pi.notices.at(-1), /0\.97/);
			assert.match(pi.notices.at(-1), /1,120/);
		} else if (model === "deepseek-flash") assert.match(pi.notices.at(-1), /deepseek_v4_1 .*estimate/);
		else assert(pi.notices.at(-1).includes(" · " + family + " ("));
		await pi.prompt("TASK_572");
		assert.equal(f.rows.length, 2, JSON.stringify(pi.notices));
		assert.deepEqual(f.rows[1].resultSizes, [String(tokens)]);
		await pi.close();
	});
}

test("Responses: corroborate 1.9×, return to 1× and exclude a spike in the same Session", async t => {
	// read({path:"source.txt"}): 6 tokens of arguments + 15 framing + 8 reasoning.
	// The first provider response independently rounds each counter at 1.9×.
	const samples = [
		{ total: 41800, hit: 19000, output: 55, reasoning: 15 },
		{ total: 22100, hit: 10000 },
		{ total: 288004, hit: 10000 },
	];
	const f = await setup(t, responses, [read, undefined, undefined], false, [], n => samples[n - 1]);
	f.profile({ trustUsage: true });
	const pi = await f.open();
	await pi.prompt("TASK_572" + " test".repeat(20000));
	await pi.prompt("more");
	await pi.prompt("/ctx-info --full", "adaptive occupancy");
	assert.match(pi.notices.at(-1), /reported 288004 · excluded/);
	assert.match(pi.notices.at(-1), /raw provider usage: largest reported input 288004/);
	await pi.close();
	const receipts = f.journal().filter(r => r.type === "admission" && r.outcome === "sent");
	assert.deepEqual(receipts.map(r => r.reportedInput), samples.map(s => s.total));
	const [scaled, normal, spike] = receipts.map(r => r.meter.calibration);
	assert.deepEqual([scaled.state, scaled.input, scaled.output.reasoning], ["calibrated", 22000, 8]);
	assert.deepEqual([normal.state, normal.input, normal.gain], ["aligned", 22100, 1]);
	assert.equal(spike.state, "watch");
	assert.equal(spike.input, normal.input + spike.local - normal.local);
	assert.equal(f.rows.length, 3);
	assert.ok(f.rows[1].result && f.rows[1].signed);
	assert.equal(f.entries().filter(e => e.message?.role === "toolResult").length, 1);
});

for (const api of [responses, chat]) {
	test(api + ": calibration follows saved replies across restarts with legacy trust disabled", async t => {
		// Synthetic aligned usage for the ~2.5k tool loadout. The signed
		// Responses fixture cannot be counted by the text-only prefix simulator.
		const f = await setup(t, api, [undefined, undefined, undefined], false, [],
			n => ({total: 2450 + 48 * n, hit: 0}));
		f.profile({trustUsage:false});
		const pi = await f.open();
		await pi.prompt("TASK_572");
		await pi.prompt("again");
		await pi.prompt("/ctx-info --full", "adaptive occupancy");
		assert.match(pi.notices.at(-1), /branch usage: 2\/2 matched/);
		const reading = pi.notices.at(-1).match(/adaptive occupancy: [^\n]+/)?.[0];
		assert.match(reading, /aligned/);
		await pi.close();
		const again = await f.open();
		await again.prompt("/ctx-info --full", "adaptive occupancy");
		assert.ok(again.notices.at(-1).includes(reading), again.notices.at(-1));
		await again.prompt("continue");
		await again.close();
		const receipts = f.journal().filter(r => r.type==="admission" && r.outcome==="sent");
		assert.deepEqual(receipts.map(r => r.meter?.calibration.good), [1,2,3]);
		assert.equal(f.rows.length,3);
	});
	test(api + ": ordinary Pi, no tokenProfiles, archaeology then read source and screenshot", async (t) => {
		const f = await setup(t, api, [["ctx_dig", {}], read, image], true);
		const timestamp = new Date().toISOString();
		writeFileSync(
			join(f.sessions, "prior.jsonl"),
			[
				{ type: "session", id: randomUUID(), version: 3, cwd: f.cwd, timestamp },
				{
					type: "message",
					id: "u",
					parentId: null,
					timestamp,
					message: { role: "user", content: "PAST_572", timestamp: Date.now() },
				},
			]
				.map((x) => JSON.stringify(x))
				.join("\n") + "\n",
		);
		const pi = await f.open();
		await pi.prompt("/ctx-check", "Calibration");
		assert.match(pi.notices.at(-1), /gpt-6\.3-astra.*o200k_base \(model ID\)/);
		assert.match(pi.notices.at(-1), /inline image reserve: 8192/);
		assert.equal(f.rows.length, 0);
		await pi.prompt("/ctx-dig");
		assert.equal(f.rows.length, 4, JSON.stringify([pi.notices, f.entries().at(-1).message?.errorMessage]));
		const final = f.rows.at(-1);
		assert(final.archive && final.result && final.image && final.dig);
		assert.equal(final.reasoning, api === responses);
		assert.equal(f.entries().at(-1).message.stopReason, "stop");
		await pi.close();
	});
	test(api + ": stop after read, restore defaults, reopen and continue once", async (t) => {
		const f = await setup(t, api, [api === responses ? read : image]);
		f.profile(api === responses ? { trustReasoningOutput: false } : { imageReserveTokens: "pause" });
		const pi = await f.open();
		await pi.prompt("TASK_572");
		assert.equal(f.rows.length, 1);
		assert(
			pi.notices.some(
				(m) =>
					m.includes(api === responses ? "[REASONING/continuation]" : "[MEDIA/continuation]") &&
					m.includes("read"),
			),
			JSON.stringify(pi.notices),
		);
		const [pause] = f.journal().filter((e) => e.type === "pause");
		assert.equal(pause.phase, "continuation");
		assert(!/TASK_572|data:image|SOURCE_572/.test(JSON.stringify(pause)));
		await pi.prompt("NEW_TASK", "New input not submitted");
		await pi.close();
		// Restore defaults, just as upgrading a Session paused under the old policy would do.
		rmSync(join(f.cwd, "agent/dynamite/config.json"));
		const again = await f.open();
		assert(
			again.notices.some((x) => x.includes("/ctx-continue")),
			JSON.stringify(again.notices),
		);
		await again.prompt("/ctx-continue");
		assert.equal(f.rows.length, 2, JSON.stringify(again.notices));
		assert.equal(f.rows[1].copies, 1);
		assert(api === responses ? f.rows[1].reasoning && f.rows[1].result : f.rows[1].image);
		await again.prompt("/ctx-continue", "NO_PENDING");
		assert.equal(f.rows.length, 2);
		const messages = f
			.entries()
			.map((e) => e.message)
			.filter(Boolean);
		assert.equal(messages.filter((m) => m.role === "user").length, 1);
		assert.equal(messages.filter((m) => m.role === "toolResult" && m.toolName === "read").length, 1);
		assert.deepEqual(
			messages.filter((m) => m.role === "assistant").map((m) => m.stopReason),
			["toolUse", "aborted", "stop"],
		);
		await again.close();
	});
}

test("invalid route profile holds the task locally until repaired, then continues once", async (t) => {
	const f = await setup(t, chat, [undefined]);
	f.profile({ encoding: "typo", hardInputTokens: 30000 });
	const pi = await f.open();
	await pi.prompt("TASK_572");
	assert.equal(f.rows.length, 0);
	assert(pi.notices.some((s) => s.includes("[PROFILE/input]")));
	f.profile({ encoding: "o200k_base", hardInputTokens: 30000 });
	await pi.prompt("/ctx-continue");
	assert.equal(f.rows.length, 1, JSON.stringify(pi.notices));
	assert.equal(f.rows[0].copies, 1);
	await pi.close();
});

test("accepting the first setting keeps compression off, custom thresholds and route overrides intact", async t => {
	const f = await setup(t, responses, []);
	const path = join(f.cwd, "agent/dynamite/config.json");
	f.profile({ imageReserveTokens: 4096 }, { threshold: { mode: "percentage", percentage: 73 } });
	const before = readFileSync(path, "utf8");
	const pi = await f.open();
	const field = name => ["Dynamite settings", options => {
		const found = options.find(o => o.includes(name));
		assert(found, name);
		return found;
	}];
	const first = ([value]) => value;
	await pi.settings([
		field("Async compression:"), ["Async compression", first],
		field("Cleanup trigger: 73%"), ["Cleanup trigger", first],
		["Dynamite settings"],
	]);
	assert.equal(readFileSync(path, "utf8"), before);
	await pi.settings([
		field("Async compression:"), ["Async compression", options => options.find(s => s === "on")],
		["Dynamite settings"],
	]);
	const after = JSON.parse(readFileSync(path, "utf8"));
	assert.equal(after.autoCompress, true);
	assert.equal(after.threshold.percentage, 73);
	assert.equal(after.tokenProfiles[0].imageReserveTokens, 4096);
	assert.equal(f.rows.length, 0);
	await pi.close();
});

test("Pi: set a fixed target, cancel or customize it, then reopen on a smaller model", async t => {
	const f = await setup(t, responses, []);
	const path = join(f.cwd, "agent/dynamite/config.json");
	f.profile({ imageReserveTokens: 4096 }, { threshold: { mode: "percentage", percentage: 75 } });
	const pi = await f.open();
	const field = name => ["Dynamite settings", options => {
		const found = options.find(o => o.includes(name));
		assert.ok(found, name);
		return found;
	}];
	const choose = value => options => {
		assert.ok(options.includes(value), value);
		return value;
	};
	const row = "Cleanup trigger";
	const custom = "Fixed target in tokens (e.g. 225000 or 225k)";
	const pick = [field("Cleanup trigger: 75%"), [row, choose("250k · fixed")]];
	const preview = /this Pi profile[\s\S]*250,000 tokens/;
	const original = readFileSync(path, "utf8");
	await pi.settings([...pick, [preview], ["Dynamite settings"]]);
	assert.equal(readFileSync(path, "utf8"), original);
	await pi.settings([...pick, [preview, choose("Save policy")], ["Dynamite settings"]]);
	const saved = readFileSync(path, "utf8");
	assert.deepEqual(JSON.parse(saved).threshold, { mode: "tokens", tokens: 250000 });
	await pi.prompt("/ctx-info", "250,000 tokens");
	const edit = value => pi.settings([
		field("Cleanup trigger: 250,000"), [row, choose("Custom…")], [custom, () => value],
		...(value === "225k" ? [[/225,000 tokens/, choose("Save policy")]] : []), ["Dynamite settings"],
	]);
	await edit(undefined);
	await edit("-12k");
	assert.equal(readFileSync(path, "utf8"), saved);
	await edit("225k");
	assert.equal(JSON.parse(readFileSync(path, "utf8")).threshold.tokens, 225000);
	await pi.close();
	const again = await f.open();
	await again.select("gpt-4o");
	await again.prompt("/ctx-info", "225,000 tokens");
	await again.prompt("/ctx-info --full", "cleanup trigger: 225,000 tokens");
	assert.equal(JSON.parse(readFileSync(path, "utf8")).tokenProfiles[0].imageReserveTokens, 4096);
	assert.equal(f.rows.length, 0);
	await again.close();
});

test("one Pi with no profiles switches between providers of the same model and back", async (t) => {
	const f = await setup(t, responses, [read, undefined, image, undefined, read, undefined]);
	const path = join(f.cwd, "agent", "models.json");
	const { providers } = JSON.parse(readFileSync(path, "utf8"));
	providers.relay = { ...providers.localtest };
	writeFileSync(path, JSON.stringify({ providers }));
	const pi = await f.open();
	for (const [i, provider] of ["localtest", "relay", "localtest"].entries()) {
		if (i) await pi.select("gpt-6.3-astra", provider);
		await pi.prompt(i ? "Next " + i : "TASK_572");
		assert.equal(f.rows.length, 2 * (i + 1), JSON.stringify(pi.notices));
		const last = f.rows.at(-1);
		assert(last.signed && last.result && !last.cut);
		assert.equal(last.image, i >= 1);
		assert.equal(last.copies, 1);
	}
	assert.deepEqual(f.entries().filter(e => e.message?.stopReason === "toolUse").map(e => e.message.provider),
		["localtest", "relay", "localtest"]);
	assert.equal(f.entries().filter(e => e.message?.role === "toolResult").length, 3);
	assert(!f.journal().some(e => e.type === "pause"));
	await pi.close();
	assert.equal(existsSync(join(f.cwd, "agent", "dynamite", "config.json")), false);
});

test("a signed reasoning pause can continue once over Chat with the original tool result", async t => {
	const f = await setup(t, responses, [read, undefined], false, [responses, chat]);
	f.profile({ trustReasoningOutput: false });
	const pi = await f.open();
	await pi.prompt("TASK_572");
	assert.equal(f.rows.length, 1);
	assert(pi.notices.some(m => m.includes("[REASONING/continuation]")));
	await pi.changeApi(chat);
	await pi.prompt("/ctx-continue");
	assert.equal(f.rows.length, 2, JSON.stringify(pi.notices));
	const next = f.rows[1];
	assert.equal(next.layout, "messages");
	assert(!next.signed && !next.cut);
	assert.equal(next.copies, 1);
	assert.equal(next.readResults, 1);
	assert.equal(f.entries().filter(e => e.message?.role === "toolResult").length, 1);
	await pi.close();
});

test("one running Pi switches across five APIs without profiles, keeps call results and drops foreign signatures", async (t) => {
	const tour = [
		responses,
		chat,
		"anthropic-messages",
		"google-generative-ai",
		"openai-codex-responses",
		responses,
	];
	const f = await setup(
		t,
		responses,
		tour.flatMap((_, i) => [i === 1 ? image : read, undefined]),
		false,
		tour.flatMap(step => [step, step]),
	);
	const pi = await f.open();
	for (const [i, step] of tour.entries()) {
		if (i) await pi.changeApi(step);
		await pi.prompt(i ? "Next check " + i : "TASK_572");
		assert.equal(f.rows.length, 2 * (i + 1), JSON.stringify(pi.notices));
		const [first, last] = f.rows.slice(-2);
		assert.equal(first.signed, false, step);
		assert.equal(last.signed, step !== chat, step);
		assert.equal(
			last.layout,
			step === chat || step === "anthropic-messages"
				? "messages"
				: step === "google-generative-ai"
					? "contents"
					: "input",
		);
		assert.equal(last.copies, 1);
		assert.equal(last.readResults, Math.max(1, i));
		assert.equal(last.callAddresses, i + 1, step);
		assert.equal(last.bareAddress, false, step);
		assert.equal(last.image, i >= 1);
	}
	await pi.close();
	assert.deepEqual(
		f
			.entries()
			.filter((e) => e.message?.stopReason === "toolUse")
			.map((e) => e.message.api),
		tour,
	);
	assert.equal(f.entries().filter((e) => e.message?.role === "toolResult").length, tour.length);
});
test("a pending continuation can switch model, using the new allowance and original image", async (t) => {
	const f = await setup(t, chat, [image]);
	f.profile({ imageReserveTokens: "pause" });
	const pi = await f.open();
	await pi.prompt("TASK_572");
	assert.equal(f.rows.length, 1);
	assert(pi.notices.some((m) => m.includes("[MEDIA/continuation]")));
	await pi.select("gpt-4o");
	assert.equal(f.rows.length, 1);
	await pi.prompt("/ctx-check", "inline image reserve: 8192");
	assert.match(pi.notices.at(-1), /gpt-4o.*8192/);
	await pi.prompt("/ctx-continue");
	assert.equal(f.rows.length, 2, JSON.stringify(pi.notices));
	assert.equal(f.rows[1].model, "gpt-4o");
	assert.equal(f.rows[1].copies, 1);
	assert(f.rows[1].image);
	assert.equal(f.entries().filter((e) => e.message?.role === "toolResult").length, 1);
	await pi.close();
});

for (const kind of ["custom", "custom_message"]) {
	test("paused branch with an extension " + kind + " entry after the abort", async (t) => {
		const f = await setup(t, responses, [read]);
		f.profile({ trustReasoningOutput: false });
		writeFileSync(join(f.cwd, "footer"), "");
		const first = await f.open();
		await first.prompt("TASK_572");
		await first.close();
		const entries = f.entries();
		assert.equal(entries.at(-1).customType,"fixture:summary");
		const footer = {
			type: kind, customType: "fixture:footer", id: "foot0099", parentId: entries.at(-1).id,
			timestamp: new Date().toISOString(),
			...(kind === "custom" ? { data: { count: 1 } } : { content: "OTHER_TASK", display: false }),
		};
		writeFileSync(join(f.sessions, "active.jsonl"), JSON.stringify(footer) + "\n", { flag: "a" });
		f.profile({ trustReasoningOutput: true });
		const again = await f.open();
		await again.prompt("/ctx-check", "Calibration");
		if (kind === "custom") {
			assert.match(again.notices.at(-1), /PENDING\/continuation/);
			await again.prompt("/ctx-continue");
			await again.prompt("/ctx-continue", "NO_PENDING");
			assert.equal(f.rows.length, 2);
			assert.equal(f.rows[1].copies, 1);
			assert(f.rows[1].signed && f.rows[1].result);
		} else {
			assert.match(again.notices.at(-1), /CHANGED/);
			await again.prompt("/ctx-continue", "CHANGED");
			assert.equal(f.rows.length, 1);
		}
		assert.equal(f.entries().filter(e => e.message?.role === "toolResult").length, 1);
		await again.close();
	});
}

test("unknown hidden insertion cannot borrow a cut; cancellation is visible to the next request", async (t) => {
	const f = await setup(t, responses, [read]);
	f.profile({ trustReasoningOutput: false });
	const pi = await f.open();
	await pi.prompt("TASK_572");
	f.profile({ trustReasoningOutput: true });
	await pi.prompt("/ctx-takeover cut", "authorized");
	writeFileSync(join(f.cwd, "insert"), "");
	await pi.prompt("/ctx-continue");
	assert.equal(f.rows.length, 1);
	assert(pi.notices.some((m) => m.includes("[CHANGED]")));
	await pi.prompt("/ctx-continue", "[CHANGED]");
	await pi.prompt("/ctx-cancel", "[WITHDRAWN]");
	assert.equal(f.rows.length, 1);
	await pi.prompt("FRESH");
	assert.equal(f.rows.length, 2);
	assert(f.rows.at(-1).withdrawn);
	await pi.close();
});

test("a known missing prerequisite does not pile up continuation requests or run the tool twice", async (t) => {
	const f = await setup(t, responses, [read]);
	f.profile({ trustReasoningOutput: false });
	const pi = await f.open();
	await pi.prompt("TASK_572");
	const before = f.entries().length;
	await pi.prompt("/ctx-continue", "[REASONING/continuation]");
	assert.equal(f.rows.length, 1);
	assert.equal(f.entries().length, before);
	f.profile({ trustReasoningOutput: true });
	await pi.prompt("/ctx-continue");
	assert.equal(f.rows.length, 2);
	assert.equal(f.rows[1].copies, 1);
	assert(f.rows[1].result);
	assert.equal(f.entries().filter((e) => e.message?.role === "toolResult").length, 1);
	await pi.close();
});

// The retry plugin persists a custom turn, then filters its controls from
// every context hook. Emulate both extension orders without an external dependency.
function installRetry(f, first = true) {
	const plugin = join(f.cwd, "retry.ts");
	writeFileSync(plugin, `export default function(pi) {
		pi.registerCommand("test-retry", { handler() {
			pi.sendMessage({ customType: "__retry_trigger", content: "Retrying.", display: false }, { triggerTurn: true });
		} });
		pi.on("context", e => ({
			messages: e.messages.filter(m => !(m.role === "custom" && m.customType === "__retry_trigger"))
		}));
	}`);
	const path = join(f.cwd, "agent/settings.json");
	const settings = JSON.parse(readFileSync(path, "utf8"));
	settings.packages[first ? "unshift" : "push"](plugin);
	writeFileSync(path, JSON.stringify(settings));
}

for (const first of [true, false]) {
	test("pi-retry " + (first ? "before" : "after") + " Dynamite: retry across APIs, then reopen", async (t) => {
		const f = await setup(t, chat, [new Error("unavailable"), undefined], false, [chat, responses, responses]);
		installRetry(f, first);
		const pi = await f.open();
		await pi.prompt("TASK_572");
		assert.equal(f.rows.length, 1);
		await pi.changeApi(responses);
		await pi.prompt("/ctx-continue", "[UNKNOWN]");
		assert.equal(f.rows.length, 1);
		await pi.prompt("/test-retry");
		assert.equal(f.rows.length, 2, JSON.stringify(pi.notices));
		assert.equal(f.rows.at(-1).layout, "input");
		await pi.close();

		const again = await f.open();
		await again.changeApi(responses);
		await again.prompt("Follow up on this.");
		assert.equal(f.rows.length, 3, JSON.stringify(again.notices));
		for (const row of f.rows) {
			assert.equal(row.copies, 1);
			assert.equal(row.retryText, false);
		}
		assert.equal(f.entries().filter(e => e.customType === "__retry_trigger").length, 1);
		await again.close();
	});
}

test("pi-retry cannot spend or invalidate an existing local pause", async (t) => {
	const f = await setup(t, responses, [read]);
	f.profile({ trustReasoningOutput: false });
	installRetry(f);
	const pi = await f.open();
	await pi.prompt("TASK_572");
	assert(pi.notices.some(m => m.includes("[REASONING/continuation]")));
	f.profile({ trustReasoningOutput: true });
	await pi.prompt("/test-retry");
	await pi.prompt("/test-retry");
	assert.equal(f.rows.length, 1);
	assert.match(pi.notices.join("\n"), /still paused.*ctx-continue/);
	await pi.close();
	const again = await f.open();
	await again.prompt("/ctx-check", "Calibration");
	assert.match(again.notices.at(-1), /PENDING\/continuation/);
	await again.prompt("/ctx-continue");
	await again.prompt("/ctx-continue", "NO_PENDING");
	assert.equal(f.rows.length, 2);
	assert.equal(f.rows[1].copies, 1);
	assert.equal(f.rows[1].readResults, 1);
	assert.equal(f.rows[1].retryText, false);
	assert.equal(f.entries().filter(e => e.message?.role === "toolResult").length, 1);
	await again.close();
});

test("an unrelated hidden insertion alongside a retry still invalidates a pause", async (t) => {
	const f = await setup(t, responses, [read]);
	f.profile({ trustReasoningOutput: false });
	installRetry(f);
	const pi = await f.open();
	await pi.prompt("TASK_572");
	writeFileSync(join(f.cwd, "insert"), "");
	await pi.prompt("/test-retry");
	await pi.prompt("/ctx-continue", "CHANGED");
	assert.equal(f.rows.length, 1);
	assert.equal(f.journal().filter(e => e.type === "pause").length, 1);
	await pi.close();
});

const overflow = message => ({ httpError: { message, type: "invalid_request_error", code: "context_length_exceeded" } });
const joint = (output = 128000) => overflow(
	"This model's maximum context length is 160000 tokens. However, you requested " +
	(51000 + output) + " tokens (51000 in the messages, " + output + " in the completion).",
);

for (const api of [responses, chat]) {
	test(api + ": a confirmed joint limit retries once with the identical input and a smaller output", async t => {
		const f = await setup(t, api, [read, joint(), undefined, undefined]);
		f.profile({ trustReasoningOutput: true });
		const pi = await f.open();
		await pi.prompt("TASK_572");
		assert.equal(f.rows.length, 2, JSON.stringify(pi.notices));
		assert.equal(f.rows[1].maxOutput, 128000);
		assert(f.journal().some(e => e.outcome === "rejected"), JSON.stringify(pi.notices));
		await pi.nextRun();
		assert.equal(f.rows.length, 3, JSON.stringify(pi.notices));
		assert.equal(f.rows[2].inputHash, f.rows[1].inputHash);
		assert.equal(f.rows[2].maxOutput, 109000);
		assert.equal(f.rows[2].readResults, 1);
		assert.equal(f.rows[2].copies, 1);
		assert.equal(f.rows[2].cut, false);
		assert.equal(f.entries().filter(e => e.message?.role === "toolResult").length, 1);
		await pi.prompt("/ctx-continue", "NO_PENDING");
		await pi.prompt("Follow up");
		assert.equal(f.rows.length, 4);
		assert.equal(f.rows[3].copies, 1);
		assert.equal(f.rows[3].maxOutput, 128000);
		assert(f.journal().some(e => e.outcome === "sent" && e.reportedInput === 1200));
		await pi.close();
	});
}

test("real Pi sends over 144k input with 128k output; the provider decides whether it fits", async t => {
	const f = await setup(t, responses, [undefined]);
	f.profile({ trustReasoningOutput: true }, {threshold:{mode:"percentage",percentage:75}});
	const pi = await f.open();
	await pi.prompt("TASK_572 " + "321 ".repeat(75000));
	assert.equal(f.rows.length,1,JSON.stringify(pi.notices));
	assert.equal(f.rows[0].copies,1);
	assert.equal(f.rows[0].maxOutput,128000);
	assert(!f.rows[0].cut);
	const last = f.journal().findLast(e => e.type === "admission");
	assert.equal(last.outcome,"sent");
	assert(last.tokens > 144000, String(last.tokens));
	assert.equal(last.reportedInput,1200); // Fixture usage differs from the local estimate.
	await pi.close();
});

test("a second joint refusal preserves the original tool continuation and never loops", async t => {
	const again = overflow("This model's maximum context length is 150000 tokens. However, you requested 160000 tokens (51000 in the messages, 109000 in the completion).");
	const f = await setup(t, responses, [read, joint(), again, undefined]);
	f.profile({ trustReasoningOutput: true });
	const pi = await f.open();
	await pi.prompt("TASK_572");
	await pi.nextRun();
	await delay(400);
	assert.equal(f.rows.length, 3);
	const holds = f.journal().filter(e => e.type === "pause");
	assert.deepEqual(holds.map(e => e.phase), ["continuation","continuation"]);
	assert.equal(holds[1].code, "PROVIDER_LIMIT");
	assert.equal(f.entries().filter(e => e.message?.role === "toolResult").length, 1);
	await pi.close();
});

test("a numeric input refusal below the working target only cuts after consent", async t => {
	const f = await setup(t, responses, [undefined, undefined, read,
		overflow("Input length (33000) exceeds model's maximum context length (31000)"), undefined]);
	f.profile({ trustReasoningOutput: true }, {protectedTail:{steps:1,tokens:1}});
	const pi = await f.open();
	await pi.prompt("PAST_572" + " data".repeat(9000));
	await pi.prompt("Other task");
	await pi.prompt("TASK_572");
	assert.equal(f.rows.length, 4);
	assert(f.rows.at(-1).archive && !f.rows.at(-1).cut);
	await pi.prompt("/ctx-takeover cut", "authorized");
	await pi.prompt("/ctx-continue");
	assert.equal(f.rows.length, 5, JSON.stringify(pi.notices));
	assert(f.rows.at(-1).cut && !f.rows.at(-1).archive && f.rows.at(-1).result);
	assert.equal(f.rows.at(-1).copies, 1);
	assert.equal(f.entries().filter(e => e.message?.role === "toolResult").length, 1);
	assert(f.entries().some(e => e.message?.role === "user" && JSON.stringify(e.message).includes("PAST_572")));
	await pi.close();
});

test("a provider input refusal persists a continuation without blindly replaying tools or trimming", async t => {
	const f = await setup(t, responses, [read, overflow("Your input exceeds the context window of this model."), undefined]);
	f.profile({ trustReasoningOutput: true });
	const pi = await f.open();
	await pi.prompt("TASK_572");
	assert.equal(f.rows.length, 2);
	assert(f.journal().some(e => e.code === "PROVIDER_LIMIT" && e.phase === "continuation"), JSON.stringify(pi.notices));
	await pi.close();
	const again = await f.open();
	await again.select("gpt-4o");
	await again.prompt("/ctx-continue");
	assert.equal(f.rows.length, 3, JSON.stringify(again.notices));
	assert.equal(f.rows[2].readResults, 1);
	assert.equal(f.rows[2].copies, 1);
	assert.equal(f.entries().filter(e => e.message?.role === "toolResult").length, 1);
	await again.close();
});

test("a transport failure after dispatch never grants continuation", async (t) => {
	const f = await setup(t, responses, [new Error("provider unavailable")]);
	const pi = await f.open();
	await pi.prompt("TASK_572");
	assert.equal(f.rows.length, 1);
	assert.equal(
		f
			.journal()
			.filter((e) => e.type === "admission")
			.at(-1).outcome,
		"unknown",
	);
	assert(!f.journal().some((e) => e.type === "pause"));
	await pi.prompt("/ctx-continue", "[UNKNOWN]");
	assert.equal(f.rows.length, 1);
	await pi.close();
});

test("a stopped dig may carry existing evidence, but continuing cannot reopen access", async (t) => {
	const f = await setup(t, responses, [["ctx_dig", {}]]);
	f.profile({ trustReasoningOutput: false });
	const timestamp = new Date().toISOString();
	writeFileSync(
		join(f.sessions, "prior.jsonl"),
		[
			{ type: "session", id: randomUUID(), version: 3, cwd: f.cwd, timestamp },
			{
				type: "message",
				id: "u",
				parentId: null,
				timestamp,
				message: { role: "user", content: "PAST_572", timestamp: Date.now() },
			},
		]
			.map((x) => JSON.stringify(x))
			.join("\n") + "\n",
	);
	const pi = await f.open();
	await pi.prompt("/ctx-dig");
	assert.equal(f.rows.length, 1);
	assert(f.rows[0].dig);
	const before = f.entries().length;
	await pi.prompt("/ctx-dig alternate", "[PENDING]");
	assert.equal(f.entries().length, before);
	f.profile({ trustReasoningOutput: true });
	await pi.prompt("/ctx-continue");
	assert.equal(f.rows.length, 2, JSON.stringify(pi.notices));
	assert(f.rows[1].archive && !f.rows[1].dig);
	await pi.close();
});

test("reopening a changed result cannot resume with the same entry IDs", async (t) => {
	const f = await setup(t, chat, [image]);
	f.profile({ imageReserveTokens: "pause" });
	const pi = await f.open();
	await pi.prompt("TASK_572");
	await pi.close();
	const lines = f.entries();
	lines.find((e) => e.message?.role === "toolResult").message.content = [{ type: "text", text: "replacement" }];
	writeFileSync(join(f.sessions, "active.jsonl"), lines.map((e) => JSON.stringify(e)).join("\n") + "\n");
	const again = await f.open();
	await again.prompt("/ctx-continue", "[CHANGED]");
	assert.equal(f.rows.length, 1);
	await again.close();
});

for (const api of [responses, chat, "anthropic-messages", "google-generative-ai", "openai-codex-responses"]) {
	test(api + ": resume foreign calls, authorize cut once, reopen and expand original #3", async (t) => {
		const expand = ["ctx_expand", { tag: 3, tokenLimit: 512 }];
		const f = await setup(t, api, [undefined, expand, expand, undefined]);
		f.profile(
			{ encoding: "o200k_base", trustReasoningOutput: true, imageReserveTokens: 8192 },
			{ threshold: { mode: "tokens", tokens: 35000 }, protectedTail: { steps: 3, tokens: 4000 } },
		);
		const timestamp = new Date().toISOString();
		const seed = [{ type: "session", id: randomUUID(), version: 3, cwd: f.cwd, timestamp }];
		function add(message) {
			seed.push({
				type: "message",
				id: "mx" + seed.length,
				parentId: seed.at(-1).type === "session" ? null : seed.at(-1).id,
				timestamp,
				message: { timestamp: Date.now(), ...message },
			});
		}
		add({ role: "user", content: "Prior task" });
		for (let i = 0; i < 13; i++) {
			const id = "old:" + i + "." + "x".repeat(44) + "|fc_origin";
			add({
				role: "assistant",
				api: api === chat ? responses : chat,
				provider: "other",
				model: "different",
				stopReason: "toolUse",
				usage: { input: 4000, output: 140, cacheRead: 0, cacheWrite: 0, totalTokens: 4140 },
				content: [
					{ type: "text", text: "check " + i, textSignature: "old-text-id-" + i },
					{ type: "toolCall", id, name: "read", arguments: { path: "file" + i } },
				],
			});
			add({
				role: "toolResult",
				toolCallId: id,
				toolName: "read",
				isError: false,
				content: [
					{
						type: "text",
						text: (i === 0 ? "FOSSIL_572" : i === 12 ? "RETAINED_572" : "") + " material".repeat(3900),
					},
				],
			});
		}
		const original = seed.map((x) => JSON.stringify(x)).join("\n") + "\n";
		const file = join(f.sessions, "active.jsonl");
		writeFileSync(file, original);
		const pi = await f.open();
		await pi.prompt("TASK_572");
		assert.equal(f.rows.length, 0);
		assert(
			pi.notices.some((m) => m.includes("[TAKEOVER/input]")),
			JSON.stringify(pi.notices),
		);
		await pi.prompt("/ctx-takeover cut", "authorized");
		await pi.prompt("/ctx-continue");
		assert.equal(f.rows.length, 1, JSON.stringify(pi.notices));
		await pi.close();
		const again = await f.open();
		await again.prompt("Read the original evidence");
		assert.equal(f.rows.length, 4, JSON.stringify(again.notices));
		// Both cold and repeated reads resolve the tag without advancing search.
		const pages = f
			.entries()
			.filter((e) => e.message?.toolName === "ctx_expand")
			.map((e) => JSON.parse(e.message.content[0].text));
		assert.equal(pages.length, 2);
		assert.equal(pages[0].version, pages[1].version);
		assert(pages.every((p) => p.id === "entry:mx3" && p.tokenCount <= 512));
		assert(pages.every(p => p.complete && p.text.includes("FOSSIL_572")));
		assert(f.rows.every((x) => x.cut && x.foreignTail && x.copies === 1));
		assert.deepEqual(
			f.rows.map((x) => x.reread),
			[false, false, true, true],
		);
		assert(readFileSync(file, "utf8").startsWith(original));
		await again.close();
	});
}
for (const api of [responses, chat, "openai-codex-responses", "anthropic-messages", "google-generative-ai"]) test(api + ": actual Pi Write joins a cleanup once across reopens, with local help", async t => {
	const write = ["ctx_write", { text: "Check job id. Verify live state.", key: "handoff" }];
	const f = await setup(t, api, [read, undefined, write, undefined, undefined, undefined]);
	f.profile({}, {protectedTail:{steps:2,tokens:1}});
	const pi = await f.open();
	await pi.prompt("/ctx-dig --help", "Usage: /ctx-dig");
	assert.equal(f.rows.length, 0);
	await pi.prompt("TASK_572");
	await pi.prompt("Record next step");
	assert(f.rows.length === 4, JSON.stringify(pi.notices));
	assert(f.rows.every(row => row.notes === 0));
	await pi.prompt("/ctx-reduce #2-3", "queued");
	const before=f.journal().length;
	await pi.prompt("/ctx-flush --help", "Usage: /ctx-flush");
	await pi.prompt("/ctx-info --help", "Usage: /ctx-info");
	assert.equal(f.journal().length,before);
	await pi.prompt("/ctx-flush","Agent note");
	await pi.close();
	for (let n=4;n<=5;n++) {
		const next=await f.open();
		await next.prompt("continue");
		assert.equal(f.rows.length,n+1,JSON.stringify(next.notices));
		assert.equal(f.rows[n].notes,1);
		assert.equal(f.rows[n].noteRole,api === "google-generative-ai" ? "model" : "assistant");
		assert(f.rows[n].folded);
		await next.close();
	}
	assert.equal(f.entries().filter(e=>e.message?.toolName==="read").length,1);
	assert.equal(f.journal().filter(e=>e.type==="write"&&e.op==="apply").length,1);
});

for (const api of [responses, chat, "openai-codex-responses", "anthropic-messages", "google-generative-ai"]) {
	test(api + ": pressure on a new user correction keeps that input after the Agent note", async t => {
		const write = ["ctx_write", { text: "Check remote access first", key: "handoff" }];
		const f = await setup(t, api, [read, undefined, write, undefined, undefined, undefined]);
		writeFileSync(join(f.cwd, "source.txt"), "SOURCE_572 ".repeat(2400));
		f.profile({}, {protectedTail:{steps:2,tokens:1}});
		const pi = await f.open();
		await pi.prompt("TASK_572");
		await pi.prompt("Prepare the handoff");
		await pi.prompt("/ctx-reduce #2-3", "queued");
		f.profile({}, {threshold:{mode:"tokens",tokens:1200}, protectedTail:{steps:2,tokens:1}});
		await pi.prompt("LOCAL_ONLY_572");
		const next = f.rows[4];
		assert.equal(next?.notes, 1, JSON.stringify(pi.notices));
		assert.equal(next.lastRole, "user");
		assert(next.latestAfterNote);
		await pi.close();
		const again = await f.open();
		await again.prompt("continue");
		assert.equal(f.rows[5].notes, 1);
		assert(f.rows[5].latestAfterNote);
		await again.close();
	});
}

for (const api of ["anthropic-messages", "google-generative-ai"]) {
	test(api + ": a mid-turn automatic Write leaves tool results at the end rather than generating a prefill", async t => {
		const f = await setup(t, api, [read, undefined, ["ctx_write",{text:"Check the receipt"}], undefined,
			["ctx_reduce", {tags:"#2-3"}], undefined, undefined]);
		writeFileSync(join(f.cwd, "source.txt"), "SOURCE_572 ".repeat(2400));
		f.profile({}, {threshold:{mode:"tokens",tokens:1200}, protectedTail:{steps:2,tokens:1}});
		const pi = await f.open();
		await pi.prompt("TASK_572");
		await pi.prompt("Prepare");
		await pi.prompt("mark");
		assert.equal(f.rows[5]?.notes, 1, JSON.stringify(pi.notices));
		assert.equal(f.rows[5].lastRole, "user");
		await pi.prompt("continue");
		assert.equal(f.rows[6].notes, 1);
		assert.equal(f.entries().filter(e=>e.message?.toolName==="ctx_reduce").length,1);
		await pi.close();
	});
}

for (const api of ["anthropic-messages", "openai-codex-responses"]) {
	test(api + ": budget a fresh handoff and reopen it after folding the writing exchange", async t => {
		const action = ["codemode", { code: `
			await tools.ctx_write({key:"job", text:"Verify the receipt before retrying"});
			await tools.ctx_reduce({tags:"#2-3", reason:"finished reading"});
		` }];
		const f = await setup(t, api, [read, undefined, action, undefined, undefined, undefined, undefined]);
		writeFileSync(join(f.cwd, "source.txt"), "SOURCE_572 ".repeat(2400));
		f.profile({}, { threshold: { mode:"tokens", tokens:1200 }, protectedTail: { steps:2, tokens:1 } });
		const pi = await f.open();
		await pi.prompt("TASK_572");
		await pi.prompt("Prepare the handoff and release the read");
		assert.equal(f.rows[3]?.notes, 1, JSON.stringify(pi.notices));
		if (api === "anthropic-messages") assert.equal(f.rows[3].lastRole, "user");
		// Codex initially sees a newer tool receipt before the note. Folding
		// that exchange removes the receipt, so Pi now checks the note's usage.
		await pi.prompt("Check next step");
		await pi.prompt("Confirm");
		await pi.prompt("/ctx-reduce #6-7", "queued");
		await pi.prompt("/ctx-flush", "applied");
		await pi.close();
		const again = await f.open();
		await again.prompt("continue");
		assert.equal(f.rows[6]?.notes, 1, JSON.stringify(again.notices));
		assert(f.rows[6].handoffFolded);
		assert.equal(f.entries().filter(e => e.message?.toolName === "codemode").length, 1);
		assert.equal(f.journal().filter(e => e.type === "write" && e.op === "apply").length, 1);
		await again.close();
	});
}

test("Pi Codemode: sample the issuing request; after Write, refresh from the current queue", async t => {
	const action = ["codemode", {code:`
		const a = await tools.ctx_expand({view:"status"});
		const b = await tools.ctx_expand({view:"users", limit:4, tokenLimit:420});
		await tools.ctx_write({key:"draft",text:"review the pilot"});
		const c = await tools.ctx_expand({view:"status"});
		return [a.asOf, b.users[0].text, c.asOf]
	`}];
	const f = await setup(t, responses, [action, undefined]);
	const pi = await f.open();
	await pi.prompt("TASK_572");
	await pi.close();
	const [result] = f.entries().filter(e=>e.message?.toolName==="codemode");
	assert.match(JSON.stringify(result.message.content),/request.*TASK_572.*current/);
});

test("Pi Codemode: optional reads preserve saved helpers, following steps and results across restart", async t => {
	const work = ["codemode", {code:`
		store("sread", '() => tools.read({path:"source.txt",offset:null,limit:null})')
		await eval(load("sread"))()
		const a = await tools.ctx_expand({view:"status",tokenLimit:400})
		await tools.ctx_write({text:"do not relaunch",key:"job"})
		const b = await tools.ctx_expand({view:"status",tokenLimit:340})
		const c = await tools.ctx_expand({view:"preview",tokenLimit:1})
		const d = await tools.ctx_expand({tag:987654})
		if (c.ok !== false || d.ok !== false) throw Error("false success")
		store("continued", [a.asOf,b.asOf,c.reason,d.reason])
		return "CONTINUED"
	`}];
	const check = ["codemode", {code:`
		return [load("continued"), (await eval(load("sread"))()).includes("SOURCE_572"),
			(await tools.ctx_expand({view:"preview",tokenLimit:4000})).writes[0].text]
	`}];
	const f = await setup(t, responses, [work, undefined, check, undefined]);
	const pi = await f.open();
	await pi.prompt("TASK_572");
	await pi.close();
	const next = await f.open();
	await next.prompt("check");
	await next.close();
	const rows = f.entries().filter(e=>e.message?.toolName==="codemode").map(e=>e.message);
	assert.equal(rows.length,2);
	for (const row of rows) assert(!row.isError,JSON.stringify(row.content));
	assert.match(JSON.stringify(rows[0].content),/CONTINUED/);
	assert.match(JSON.stringify(rows[1].content),/request.*current.*insufficient_budget.*source_unavailable.*true.*do not relaunch/);
	assert.equal(f.journal().filter(r=>r.type==="write").length,1);
});

test("Pi Codemode: inspect a failed wrapper after restarting and recover its committed effects without replay", async t => {
	const fail = ["codemode", {code:`
		await tools.read({path:"source.txt",offset:null,limit:null});
		await tools.ctx_write({key:"job",text:"pilot"});
		await tools.ctx_write({key:"job",text:"check the receipt first"});
		store("unfinished",1);
		throw Error("wrapper failed");
		await tools.ctx_reduce({tags:"#1",reason:"not executed"});
	`}];
	const check = ["codemode", {code:`
		const {results} = await tools.ctx_expand({view:"failures"});
		const {writes} = await tools.ctx_expand({view:"preview"});
		return [results[0].nested.map(c=>c.tool).join(","),writes[0].text,load("unfinished")===undefined?"not stored":"unexpected"];
	`}];
	const f = await setup(t, responses, [fail, undefined, check, undefined]);
	const pi = await f.open();
	await pi.prompt("TASK_572");
	await pi.close();
	const next = await f.open();
	await next.prompt("inspect only");
	await next.close();
	const results = f.entries().filter(e=>e.message?.toolName==="codemode").map(e=>e.message);
	assert.equal(results.length,2);
	assert(results[0].isError, JSON.stringify(results[0].content));
	const text=JSON.stringify(results[1].content);
	assert.match(text,/read,ctx_write,ctx_write/);
	assert.match(text,/check the receipt first/);
	assert.match(text,/not stored/);
	assert.equal(f.journal().filter(r=>r.type==="write").length,2);
	assert.equal(f.journal().filter(r=>r.type==="reduce").length,0);
});

test("abrupt Pi exit: verify partial effects, correct a stale job status and finish only the missing report", async t => {
	const script = code => ["codemode", { code }];
	const reserve = script(`
		await tools.write({path:"reservation", content:"reserved"})
		await tools.ctx_write({key:"job", text:"Remote job was running. Check before retry."})
		throw Error("interrupted between reservation and report")
	`);
	const recover = script(`
		const {users} = await tools.ctx_expand({view:"resume"})
		const {results:[failed]} = await tools.ctx_expand({view:"failures"})
		const {text} = await tools.ctx_expand({tag:failed.callTag})
		if (!users[0].text.includes("LOCAL_ONLY_572") || !text.includes("reservation") ||
			!failed.nested.some(c => c.tool==="write" && c.status==="ok")) throw Error("missing evidence")
		const job = await tools.read({path:"reservation", offset:null, limit:null})
		if (!job.includes("stopped-127")) throw Error("missing or replayed reservation")
		return tools.write({path:"report", content:"127 done; stopped; local only"})
	`);
	const f = await setup(t, responses, [read, undefined, reserve, undefined, recover, undefined, undefined]);
	const reservation = join(f.cwd, "reservation"), report = join(f.cwd, "report");
	writeFileSync(join(f.cwd, "source.txt"), "SOURCE_572 ".repeat(2400));
	const protectedTail = { steps: 2, tokens: 1 };
	f.profile({}, { protectedTail });
	const first = await f.open();
	await first.prompt("TASK_572");
	await first.prompt("Reserve a remote job");
	assert.equal(readFileSync(reservation, "utf8"), "reserved");
	assert(!existsSync(report));
	await first.prompt("/ctx-reduce #2-3", "queued");
	await first.interrupt();

	writeFileSync(reservation, "stopped-127");
	f.profile({}, { protectedTail, threshold: { mode: "tokens", tokens: 1200 } });
	const next = await f.open();
	await next.prompt("LOCAL_ONLY_572");
	assert.equal(f.rows[4].notes, 1);
	assert(f.rows[4].latestAfterNote);
	assert.equal(readFileSync(report, "utf8"), "127 done; stopped; local only");
	await next.interrupt();

	const again = await f.open();
	await again.prompt("Continue");
	await again.close();
	assert.equal(f.rows[6].notes, 1);
	assert.equal(readFileSync(reservation, "utf8"), "stopped-127");
	assert.equal(f.entries().filter(e => e.message?.toolName === "codemode").length, 2);
	assert.equal(f.journal().filter(e => e.type === "write" && e.op === "apply").length, 1);
});

test("Pi lifecycle: mark a small pair, fold, summarize, reopen and use the original by tag", async t => {
	const phase = ["ctx_compress", {id:"work", tags:"#1-4", replacementText:"Report saved, source #3."}];
	const merge = ["ctx_compress", { id:"review", tags:"Compaction:1,#5-6",
		replacementText:"Report saved and checked. Original: #3." }];
	const f = await setup(t, responses, [read, undefined, undefined, phase, undefined,
		["ctx_expand", {tag:3,tokenLimit:512}], undefined, merge, undefined, undefined]);
	f.profile({}, { protectedTail:{ steps:2, tokens:1 } });
	const pi = await f.open();
	await pi.prompt("TASK_572");
	await pi.prompt("Finished reading");
	await pi.prompt("/ctx-reduce #2-3", "queued");
	await pi.prompt("/ctx-flush", "applied");
	const beforeCheck = f.journal().length;
	await pi.prompt("/ctx-check", "usage after cleanup: waiting");
	assert.equal(f.journal().length, beforeCheck);
	await pi.prompt("Record the finished phase");
	assert.equal(f.rows.length, 5, JSON.stringify(pi.notices));
	assert(f.rows[3].folded && !f.rows[3].result);
	await pi.prompt("/ctx-check", "output budget (sent)");
	assert.match(pi.notices.at(-1), /usage after cleanup: (confirmed|reported)/);
	await pi.prompt("/ctx-info --full", "tool declarations within fixed");
	assert.match(pi.notices.at(-1), /remaining after ready.*records/);
	const receipt = f.entries().find(e => e.message?.toolName === "ctx_compress").message;
	assert.equal(JSON.parse(receipt.content[0].text).state, "queued");
	await pi.prompt("/ctx-flush", "committed");
	await pi.close();
	const again = await f.open();
	await again.prompt("Verify the source");
	assert.equal(f.rows.length, 7, JSON.stringify(again.notices));
	assert(f.rows[5].phase && !f.rows[5].folded && !f.rows[5].result);
	assert.equal(f.rows[5].copies, 1);
	assert(f.rows[6].phase && f.rows[6].result);
	await again.prompt("Merge the finished stages");
	const second = f.entries().filter(e => e.message?.toolName === "ctx_compress").at(-1).message;
	assert.equal(JSON.parse(second.content[0].text).state, "queued");
	await again.prompt("/ctx-flush", "committed");
	await again.close();
	const next = await f.open();
	await next.prompt("Continue from the review");
	assert.equal(f.rows.length, 10, JSON.stringify(next.notices));
	assert(f.rows[9].merged && !f.rows[9].phase && f.rows[9].result);
	assert.equal(f.rows[9].copies, 1);
	assert.equal(f.entries().filter(e => e.message?.toolName === "read").length, 1);
	await next.close();
});

test("Pi forwards removal diagnostics to the journal and the next reply replaces them", async t => {
	const f = await setup(t, responses, [read, undefined, undefined], false, [], n => ({
		total: 20000, hit: 0, output: 64, reasoning: 43,
		transformations: n === 2 ? [{ id: "rs_1", type: "reasoning", action: "removed", reason: "organization_mismatch" }] : [],
	}));
	const pi = await f.open();
	await pi.prompt("TASK_572");
	await pi.prompt("/ctx-info --full", "GPT replay");
	assert.match(pi.notices.at(-1), /reported removed 1 items.*1 whole steps/);
	assert.match(pi.notices.at(-1), /organization_mismatch: 1/);
	await pi.close();
	const reopened = await f.open();
	await reopened.prompt("/ctx-info --full", "GPT replay");
	assert.match(reopened.notices.at(-1), /reported removed 1 items/);
	await reopened.prompt("again");
	await reopened.prompt("/ctx-info --full", "GPT replay");
	assert.match(reopened.notices.at(-1), /reported removed 0 items/);
	assert(f.rows[2].items.includes("rs_1"));
	await reopened.close();
});

test("GPT replay over loopback: current turn, selective reduction, then recovery with Default", async t => {
	const f = await setup(t, responses, [read, read, undefined, undefined, undefined]);
	const policy = reasoningReplay => f.profile({ reasoningReplay }, { protectedTail: { steps: 2, tokens: 1 } });
	policy("current_turn");
	const pi = await f.open();
	await pi.prompt("TASK_572");
	assert.equal(f.rows.length, 3, JSON.stringify(pi.notices));
	assert(f.rows.every(r => r.replay === "current_turn"));
	assert.deepEqual(f.rows[2].items, ["rs_1", "rs_2"]);
	await pi.close();
	policy("selective");
	const selective = await f.open();
	await selective.prompt("/ctx-reduce Reasoning:2", "queued");
	await selective.prompt("/ctx-flush", "applied");
	await selective.prompt("NEXT");
	assert.equal(f.rows[3].replay, undefined);
	assert.deepEqual(f.rows[3].items, ["rs_2", "rs_3"]);
	await selective.close();
	policy();
	const reset = await f.open();
	await reset.prompt("NEXT");
	assert.deepEqual(f.rows[4].items, ["rs_1", "rs_2", "rs_3", "rs_4"]);
	assert.equal(f.entries().filter(e => e.message?.role === "toolResult").length, 2);
	await reset.close();
});

test("Google: a queued Reasoning mark changes one call signature on the actual Pi transport after restart", async t => {
	const f = await setup(t, "google-generative-ai", [read, read, undefined, undefined]);
	f.profile({}, { protectedTail: { steps: 2, tokens: 1 } });
	const pi = await f.open();
	await pi.prompt("TASK_572");
	assert.equal(f.rows.length, 3, JSON.stringify(pi.notices));
	const before = f.rows.at(-1).googleCalls;
	assert.deepEqual(before.map(c => c[2]), ["Zml4dHVyZQ==", "Zml4dHVyZQ=="]);
	await pi.prompt("/ctx-reduce Reasoning:2", "queued");
	assert.match(pi.notices.at(-1), /queued 1 item.*Reasoning:2/);
	await pi.prompt("/ctx-flush", "applied");
	await pi.close();
	const again = await f.open();
	await again.prompt("NEXT");
	assert.equal(f.rows.length, 4, JSON.stringify(again.notices));
	const expected = structuredClone(before);
	expected[0][2] = "skip_thought_signature_validator";
	assert.deepEqual(f.rows.at(-1).googleCalls, expected);
	assert.equal(f.rows.at(-1).readResults, 2);
	assert.equal(f.entries().filter(e => e.message?.role === "toolResult").length, 2);
	await again.close();
});

for (const api of [responses, "openai-codex-responses"]) {
	test(api + ": continue past a truncated reasoning-only reply without repeating the preceding tool", async t => {
		const f = await setup(t, api, [read, { truncatedReasoning: true }, undefined, undefined]);
		const pi = await f.open();
		await pi.prompt("TASK_572");
		assert.equal(f.rows.length, 2, JSON.stringify(pi.notices));
		const fragment = f.entries().at(-1);
		assert.equal(fragment.message.stopReason, "length");
		assert.equal(fragment.message.rawStopReason, "incomplete.max_output_tokens");
		assert.equal(fragment.message.usage.output, 0);
		assert.equal(JSON.parse(fragment.message.content[0].thinkingSignature).id, "rs_2");
		await pi.prompt("Continue");
		assert.equal(f.rows.length, 3, JSON.stringify(pi.notices));
		await pi.close();

		const again = await f.open();
		await again.prompt("NEXT");
		assert.equal(f.rows.length, 4, JSON.stringify(again.notices));
		assert.deepEqual(f.rows.slice(2).map(r => r.items), [["rs_1"], ["rs_1", "rs_3"]]);
		assert(f.rows.slice(2).every(r => r.result && r.copies === 1));
		assert.deepEqual(f.entries().find(e => e.id === fragment.id), fragment);
		assert.equal(f.entries().filter(e => e.message?.role === "toolResult").length, 1);
		await again.close();
	});
}

for (const api of ["anthropic-messages", "google-generative-ai", "openai-codex-responses"]) {
	test(api + ": real SDK sends signed tools, screenshot and restart to loopback", async (t) => {
		const f = await setup(t, api, [read, image, undefined]);
		const pi = await f.open();
		await pi.prompt("TASK_572");
		assert.equal(f.rows.length, 3, JSON.stringify(pi.notices));
		const last = f.rows.at(-1);
		assert(last.result && last.image && last.signed && last.prompt > 20, JSON.stringify(last));
		assert.equal(f.entries().at(-1).message.stopReason, "stop");
		await pi.close();
		const again = await f.open();
		await again.prompt("NEXT");
		assert.equal(f.rows.length, 4, JSON.stringify(again.notices));
		assert.equal(f.rows.at(-1).copies, 1);
		assert(f.rows.at(-1).result && f.rows.at(-1).image && f.rows.at(-1).signed);
		assert.equal(f.entries().filter((e) => e.message?.role === "toolResult").length, 2);
		await again.close();
	});
	test(api + ": explicit pause for signed reasoning still stops before the second request", async (t) => {
		const f = await setup(t, api, [read]);
		f.profile({ trustReasoningOutput: false, trustUsage: true });
		const pi = await f.open();
		await pi.prompt("TASK_572");
		assert.equal(f.rows.length, 1, JSON.stringify(pi.notices));
		assert(
			pi.notices.some((s) => s.includes("[REASONING/continuation]")),
			JSON.stringify(pi.notices),
		);
		await pi.close();
	});
}
for (const mode of ["print", "json"])
	test(mode + ": stable refusal on stderr, stdout retains its native format", async (t) => {
		const f = await setup(t, "google-vertex", []);
		const pi = f.launch(...(mode === "json" ? ["--mode", "json"] : ["--print"]), "TASK_572");
		let stderr = "",
			stdout = "";
		pi.stdout.on("data", (s) => (stdout += s));
		pi.stderr.on("data", (s) => (stderr += s));
		pi.stdin.end();
		// Pi 1.10 reports aborts through the event stream in JSON mode.
		assert.equal((await once(pi, "close"))[0], mode === "json" ? 0 : 1);
		assert.equal(f.rows.length, 0);
		assert.match(stderr, /\[PROTOCOL\/input\].*\/model/);
		assert.doesNotMatch(stdout, /\[PROTOCOL\/input\]/);
		if (mode === "json") {
			const events = stdout
				.trim()
				.split(/\r?\n/)
				.map((s) => JSON.parse(s));
			assert(events.some((e) => e.type === "message_end" && e.message?.stopReason === "aborted"));
			assert(events.some((e) => e.type === "agent_end"));
		} else assert.doesNotMatch(stdout, /Dynamite/);
	});
