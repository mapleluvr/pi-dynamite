// Explicit integration suite for an installed pi-subagents package. Only the
// scripted loopback provider receives prompts. No user profile or credentials.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { start } from "./provider.mjs";
import { inspectJournal, journalPath } from "../../src/journal.ts";

const root = resolve(import.meta.dirname, "../..");
const pkg = process.env.DY_TEST_PACKAGE || root;
if (!process.argv[2]) throw Error("Usage: node tests/wire/workers.mjs <pi-subagents directory> [scenario ...]");
const sub = resolve(process.argv[2]);
const names = ["ctx_compress", "ctx_expand", "ctx_reduce", "ctx_search"];
const provider = "dyfixture";
const actions = [
	["ctx_search", { query: "EVIDENCE_832", mode: "exact", includeResident: true }],
	["ctx_expand", { tag: 3, tokenLimit: 512 }],
	[
		"ctx_compress",
		{
			id: "pair-edit",
			edits: [{ resultTag: 3, mode: "patch", changes: [{ key: "/result", value: "reviewed" }] }],
		},
	],
	["ctx_reduce", { tags: "#5" }],
];
const entries = (path) =>
	readFileSync(path, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));

function observe(body) {
	const messages = body.messages ?? body.input;
	const text = JSON.stringify([body.instructions, messages]);
	return {
		model: body.model,
		advertised: text.includes("<name>dynamite-worker</name>"),
		names: body.tools?.map((t) => t.name ?? t.function.name).sort() || [],
		guidance: text.includes("Dynamite active management"),
		marked: /\[#\d+\]/.test(text),
		reading: text.includes("[text 2506 tok]"),
		resuming: text.includes("RESUME_FIXTURE"),
		sample: JSON.stringify(messages.at(-1)).slice(0, 220),
	};
}
function setup(cwd, agent, url, options) {
	const put = (file, content) =>
		writeFileSync(join(agent, file), typeof content === "string" ? content : JSON.stringify(content));
	for (const p of ["agents", "dynamite", "extensions/subagent", "sessions"])
		mkdirSync(join(agent, p), { recursive: true });
	const api = options.api || "openai-completions";
	put("settings.json", {
		packages: options.reverse ? [sub, pkg] : [pkg, sub],
		lastChangelogVersion: "1.10.0",
		compaction: { enabled: false },
		retry: { enabled: false },
	});
	put("models.json", {
		providers: {
			[provider]: {
				api,
				apiKey: "test-only",
				baseUrl: url,
				models: ["large", "small"].map((id) => ({
					id,
					contextWindow: id === "large" ? 272000 : 96000,
					maxTokens: 4000,
				})),
			},
		},
	});
	put("extensions/subagent/config.json", { toolActivation: options.dynamic ? "dynamic" : "eager" });
	put("dynamite/config.json", {
		threshold: { mode: "tokens", tokens: 200000 },
		tokenProfiles: [{ api, provider, model: "small", encoding: "o200k_base" }],
		...options.config,
	});
	put(
		"agents/dy-test.md",
		`---\nname: dy-test\ndescription: local fixture\ninheritSkills: false\n${options.tools ? "tools: " + options.tools + "\n" : ""}---\nCheck input.txt.`,
	);
	writeFileSync(join(cwd, "input.txt"), "EVIDENCE_832 " + " a".repeat(2500));
	const net = join(cwd, "local.mjs");
	writeFileSync(
		net,
		`import net from 'node:net'; const connect=net.Socket.prototype.connect;
 net.Socket.prototype.connect=function(...args){ const opts=Array.isArray(args[0])?args[0][0]:args[0]; if(!opts.path && opts.host!=='127.0.0.1')throw Error('non-test socket');return connect.apply(this,args)}`,
	);
	const env = {
		HOME: cwd,
		USERPROFILE: cwd,
		APPDATA: join(cwd, "app"),
		LOCALAPPDATA: join(cwd, "local"),
		PI_CODING_AGENT_DIR: agent,
		PI_OFFLINE: "1",
		DO_NOT_TRACK: "1",
		NODE_OPTIONS: "--import=" + pathToFileURL(net).href,
	};
	for (const k of ["PATH", "PATHEXT", "SystemRoot", "WINDIR", "COMSPEC", "TEMP", "TMP"]) env[k] = process.env[k];
	env.TEMP = env.TMP = join(cwd, "tmp");
	mkdirSync(env.TEMP);
	return env;
}
async function launch(cwd, agent, env, background) {
	const cli = join(root, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
	const extra = background ? ["-e", join(import.meta.dirname, "background-fixture.mjs")] : [];
	const child = spawn(
		process.execPath,
		[
			cli,
			"--offline",
			"--no-mcp",
			"--no-approve",
			"--no-context-files",
			"--no-skills",
			...extra,
			"--model",
			provider + "/large",
			"--session",
			join(agent, "sessions/parent.jsonl"),
			"--print",
			"PARENT FIXTURE",
		],
		{ cwd, env, timeout: 55000 },
	);
	child.stdin.end();
	let err = "";
	child.stderr.on("data", (b) => (err += b));
	child.stdout.resume();
	const [exit] = await once(child, "close");
	assert.equal(exit, 0, err);
	return err;
}
function verifyEdits(agent, record, parent, resumed) {
	const raw = entries(record.sessionFile);
	const child = inspectJournal(journalPath(agent, raw[0].id));
	assert.notEqual(raw[0].id, parent[0].id);
	assert(!inspectJournal(journalPath(agent, parent[0].id)).some((e) => ["reduce", "pair-edit"].includes(e.type)));
	for (const type of ["reduce", "pair-edit"]) assert.equal(child.filter((r) => r.type === type).length, 1);
	const results = raw.filter((e) => e.message?.role === "toolResult").map((e) => e.message);
	assert.deepEqual(
		results
			.filter((e) => e.toolName.startsWith("ctx_"))
			.map((e) => e.toolName)
			.sort(),
		resumed ? [...names, "ctx_reduce"].sort() : names,
	);
	if (resumed) assert.match(results.at(-1).content[0].text, /already queued: #5/);
	assert(results.every((m) => !m.isError));
	const body = (name) => results.find((m) => m.toolName === name).content[0].text;
	const hit = JSON.parse(body("ctx_search")).hits[0];
	const original = JSON.parse(body("ctx_expand"));
	assert.equal(hit.id, original.id);
	assert.equal(hit.version, original.version);
	assert.match(original.text, /EVIDENCE_832/);
	assert.equal(JSON.parse(body("ctx_compress")).edits[0].state, "queued");
	assert.match(body("ctx_reduce"), /queued 1/);
}
function barrier() {
	let count = 0;
	const { promise, resolve } = Promise.withResolvers();
	return async () => {
		if (++count === 2) resolve();
		let timer;
		try {
			await Promise.race([
				promise,
				new Promise((_, reject) => {
					timer = setTimeout(() => reject(Error("children did not overlap")), 9000);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	};
}
function resumedRecord(cwd, err, service) {
	const load = (file) => JSON.parse(readFileSync(join(cwd, file), "utf8"));
	if (!existsSync(join(cwd, "async-second.json")))
		throw Error(err + " " + JSON.stringify(service.rows.map((r) => [r.model, r.marked, r.guidance])));
	const first = load("async-first.json"),
		second = load("async-second.json");
	console.log("background resume: verifying new runner, original session and idempotent queue");
	assert.equal(first.state, "complete");
	assert.equal(second.state, "complete");
	assert.deepEqual(second.runtimeAcknowledgedExtensions?.ids, ["pi-dynamite:active"]);
	assert.notEqual(first.processTerminal.runnerProcessInstanceId, second.processTerminal.runnerProcessInstanceId);
	const record = first.steps[0];
	assert(record.sessionFile);
	assert.equal(record.sessionFile, second.steps[0].sessionFile);
	return record;
}

function verifyParallel(agent, journals, rows, result, err, service) {
	assert.equal(journals.length, 3);
	assert.equal(rows.length, 4);
	const records = result.details.results;
	assert.equal(records.length, 2);
	assert.notEqual(records[0].sessionFile, records[1].sessionFile);
	for (const record of records) {
		const full = record.agent === "dynamite-worker";
		// 0.90.0 omits extension acknowledgements in its compact workflow projection.
		assert.equal(record.runtimeAcknowledgedExtensions, undefined);
		const raw = entries(record.sessionFile);
		assert.equal(
			inspectJournal(journalPath(agent, raw[0].id)).filter((t) => t.type === "admission" && t.outcome === "sent")
				.length,
			2,
		);
		assert(JSON.stringify(raw).includes(full ? "LEFT_FIXTURE" : "RIGHT_FIXTURE"));
		assert(!JSON.stringify(raw).includes(full ? "RIGHT_FIXTURE" : "LEFT_FIXTURE"));
	}
	for (const row of rows) {
		assert.equal(row.guidance, row.names.includes("ctx_reduce"));
	}
	assert.equal(rows.filter((r) => r.guidance).length, 2);
	assert.match(err, /unconfirmed/);
	assert.match(service.rows.at(-1).sample, /Dynamite.*unconfirmed/);
	return;
}

function verifySingle(options, agent, journals, rows, record, ack, err, service, events) {
	const background = options.background;
	const row = rows[0];
	if (options.absent) {
		assert.equal(ack, undefined);
		assert(!row.marked);
		assert(!row.guidance);
		assert.equal(journals.length, options.config.enabled === false ? 0 : 1);
		return;
	}
	assert.equal(journals.length, 2);
	assert(record.launchResolvedExtensions.required.includes("pi-dynamite"));
	assert.equal(row.guidance, !options.restricted);
	assert.match(rows[1].sample, /EVIDENCE_832/);
	assert.equal(rows[1].reading, options.config?.showTokenHints !== false, rows[1].sample);
	const available = row.names.filter((n) => n.startsWith("ctx_"));
	const declared = [...names, "ctx_write"];
	assert.deepEqual(available, options.fork ? declared : options.restricted ? (options.allowed ?? []) : declared);
	if (options.restricted) {
		assert(ack?.some((x) => x.startsWith("pi-dynamite:limited:ctx_reduce")));
		for (const name of options.allowed ?? []) assert(!ack.join().includes(name));
		assert.match(err, /Dynamite .*ctx_reduce/);
		assert.match(service.rows.at(-1).sample, /Dynamite.*ctx_reduce/);
	} else assert.deepEqual(ack, ["pi-dynamite:active"]);
	if (options.tryDenied) {
		const raw = entries(record.sessionFile);
		const failed = raw.filter((e) => e.message?.role === "toolResult" && e.message?.isError);
		assert.equal(failed.length, 1, rows.at(-1).sample);
		assert(!inspectJournal(journalPath(agent, raw[0].id)).some((r) => r.type === "reduce"));
	}
	if (options.edit) verifyEdits(agent, record, events, background);
	if (background) assert(rows.some((r) => r.resuming && r.guidance && r.reading));
}

function fixture(options) {
	const synchronize = barrier();
	const parent = {
		agent: options.role ?? "dy-test",
		task: "CHILD FIXTURE",
		context: options.fork ? "fork" : "fresh",
		async: false,
		model: provider + "/small",
	};
	const background = options.background;
	const dispatch = options.parallel
		? {
				workflow: "parallel",
				args: {
					tasks: [
						{ agent: "dy-test", task: "RIGHT_FIXTURE", model: parent.model },
						{ agent: "dynamite-worker", task: "LEFT_FIXTURE", model: parent.model },
					],
				},
				async: false,
			}
		: parent;
	const replies = [
		...(options.dynamic ? [["subagents_enable", {}]] : []),
		background ? null : ["subagent", dispatch],
		...(options.block ? [] : [["read", { path: "input.txt" }]]),
		...(options.tryDenied ? [["ctx_reduce", { tags: "#3" }]] : []),
		...(options.edit ? actions : []),
		null,
		null,
		null,
		null,
	];
	return start({
		syntheticUsage: true,
		actions: replies,
		observe,
		selectAction: background
			? (body, n) => {
					if (body.model === "large") return null;
					const last = body.messages.at(-1);
					if (last.role === "user" && JSON.stringify(last).includes("RESUME_FIXTURE")) return actions.at(-1);
					return replies[n - 1];
				}
			: options.parallel
				? async (body, n) => {
						if (n === 1) return replies[0];
						if (body.model !== "small" || body.messages.at(-1)?.role === "tool") return null;
						await synchronize();
						return ["read", { path: "input.txt" }];
					}
				: undefined,
	});
}

async function run(label, options) {
	const cwd = mkdtempSync(join(tmpdir(), "dy-workers-")),
		agent = join(cwd, "agent");
	const background = options.background;
	const service = await fixture(options);
	let clean = !background;
	try {
		const env = setup(cwd, agent, service.url, options);
		const err = await launch(cwd, agent, env, background);
		service.check();
		const events = entries(join(agent, "sessions/parent.jsonl"));
		if (options.role === "dynamite-worker" || options.dynamic)
			assert(service.rows[options.dynamic ? 1 : 0].advertised, "dispatcher cannot discover the installed role");
		const result = events.find((e) => e.message?.toolName === "subagent")?.message;
		const record = background ? resumedRecord(cwd, err, service) : result?.details?.results?.[0];
		clean = true;
		const dir = join(agent, "dynamite/v2/sessions");
		const journals = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".sqlite")) : [];
		const rows = service.rows.filter((e) => e.model === "small");
		const ack = record?.runtimeAcknowledgedExtensions?.ids;
		console.log(
			JSON.stringify({
				label,
				requests: rows.length,
				tools: rows[0]?.names.filter((t) => t.startsWith("ctx_")),
				ack,
				journals: journals.length,
				err: err.slice(-450),
			}),
		);
		if (options.block) {
			assert.deepEqual(rows, []);
			assert.equal(result.isError, true);
			assert.equal(ack, undefined);
			assert.match(err, /\[MANDATORY\/input\]/);
			assert.equal(journals.length, 2);
			assert.match(service.rows.at(-1).sample, /Dynamite.*unconfirmed/);
			return;
		}
		assert(rows.length >= 2, result?.content?.[0]?.text?.slice(0, 450));
		if (options.parallel) verifyParallel(agent, journals, rows, result, err, service);
		else verifySingle(options, agent, journals, rows, record, ack, err, service, events);
	} finally {
		service.stop();
		if (clean) rmSync(cwd, { recursive: true, force: true });
		else console.error("preserved for inspection", cwd);
	}
}
const matrix = {
	default: { edit: true },
	packaged: { role: "dynamite-worker", edit: true, reverse: true, api: "openai-responses" },
	dynamic: { dynamic: true, role: "dynamite-worker" },
	quiet: { config: { showTokenHints: false, reviewTools: false } },
	partial: { tools: "read, ctx_search, ctx_expand", restricted: true, allowed: ["ctx_expand", "ctx_search"] },
	builtin: { role: "worker", restricted: true },
	restricted: { tools: "read", restricted: true },
	fork: { fork: true },
	restrictedFork: { fork: true, tools: "read", restricted: true, tryDenied: true },
	blocked: {
		block: true,
		config: {
			tokenProfiles: [
				{ api: "openai-completions", provider, model: "small", encoding: "o200k_base", hardInputTokens: 100 },
			],
		},
	},
	parallel: { parallel: true, tools: "read" },
	manual: { config: { workerPolicy: "manual" }, absent: true },
	disabled: { config: { enabled: false }, absent: true },
	background: { background: true, edit: true },
};
const scenarios = process.argv.length === 3 ? Object.keys(matrix) : process.argv.slice(3);
for (const label of scenarios) {
	assert(Object.hasOwn(matrix, label), "Unknown worker scenario: " + label);
	await run(label, matrix[label]);
}
console.log("Worker scenarios passed:", scenarios.length);
