// Real Pi commands, sequential RPC event observation and local HTTP only.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { start } from "./provider.mjs";
import { MARKER } from "../../src/admission.ts";
const root = resolve(import.meta.dirname, "../..");
async function scenario(api) {
	const cwd = mkdtempSync(join(tmpdir(), "dy-rpc-"));
	const agent = join(cwd, "agent"),
		source = join(cwd, "source.jsonl");
	const ext = join(cwd, "late.ts");
	const env = {
		HOME: cwd,
		USERPROFILE: cwd,
		LOCALAPPDATA: join(cwd, "local"),
		APPDATA: join(cwd, "app"),
		PI_OFFLINE: "1",
		DO_NOT_TRACK: "1",
	};
	for (const k of ["PATH", "PATHEXT", "SystemRoot", "WINDIR", "COMSPEC", "TEMP", "TMP"])
		env[k] = process.env[k];
	const actions = Array.from({ length: 6 }, () => ["read", { path: "file.txt" }]);
	const service = await start({
		actions,
		observe(body) {
			const text = JSON.stringify(body.input ?? body.messages);
			return {
				marker: text.includes(MARKER), task: text.includes("PRESERVE"), late: !!body.bad,
				copies: text.split("PRESERVE").length - 1,
				model: body.model, spent: text.includes("SPENT_DOCUMENT"),
				size: text.match(/\[text (\d+) tok\] 你好世界/)?.[1],
			};
		},
	});
	const put = (file, data) => writeFileSync(join(agent, file), JSON.stringify(data));
	mkdirSync(join(agent, "dynamite"), { recursive: true });
	put("models.json", {
		providers: {
			localtest: {
				api,
				baseUrl: service.url,
				apiKey: "test-local",
				models: ["probe", "gpt-4o", "gpt-4.1", "gpt-4"].map(id => ({ id, contextWindow: 100000, maxTokens: 1024 })),
			},
		},
	});
	put("settings.json", {
		compaction: { enabled: false },
		retry: { enabled: true, maxRetries: 2, baseDelayMs: 10 },
		lastChangelogVersion: "1.10.0",
	});
	const target = (n) =>
		put("dynamite/config.json", {
			enabled: true,
			autoCompress: false,
			threshold: { mode: "tokens", tokens: n },
			protectedTail: { steps: 2, tokens: 1 },
			tokenProfiles: [
				{
					provider: "localtest",
					model: "probe",
					api,
					trustUsage: true,
					encoding: "o200k_base",
					hardInputTokens: 58000,
				},
			],
		});
	target(50000);
	writeFileSync(join(cwd, "file.txt"), " ack".repeat(3600));
	writeFileSync(
		ext,
		`import {existsSync} from 'node:fs'
 export default function(pi){pi.on('before_provider_request',e=>{
  if(existsSync('inflate'))return {...e.payload,bad:true,tools:[{description:' extra'.repeat(80000)}]}
 })}`,
	);
	const cli = [
		join(root, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js"),
		"--agent-dir",
		agent,
		"--offline",
		"--no-mcp",
		"--no-approve",
		"--no-context-files",
		"--no-skills",
		"--no-extensions",
		"-e",
		ext,
		"-e",
		join(root, "index.ts"),
		"--system-prompt",
		"REQUIRED",
		"--model",
		"localtest/probe",
		"--session-dir",
		join(cwd, "sessions"),
	];
	const launch = (args) => spawn(process.execPath, [...cli, ...args], { env, cwd, timeout: 80000 });
	const rows = service.rows;
	let child;
	try {
		const seed = launch(["--session", source, "--print", "SEED"]);
		seed.stdout.resume();
		seed.stderr.resume();
		seed.stdin.end();
		assert.equal((await once(seed, "close"))[0], 0);
		service.check();
		assert.equal(rows.length, 7);
		const parent = readFileSync(source);
		target(14200);
		actions.push(...Array(6).fill(undefined));
		child = launch(["--fork", source, "--mode", "rpc"]);
		child.stderr.on("data", (s) => console.error(String(s).slice(0, 130)));
		const events = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
		const send = (message) => child.stdin.write(JSON.stringify({ type: "prompt", message }) + "\n");
		const until = async (goal) => {
			for (;;) {
				const event = await events.next();
				assert(!event.done, "Pi exited before expected event");
				const e = JSON.parse(event.value);
				if (e.method === "notify") console.log(api, e.message.slice(0, 180));
				if (e.type === "response" && e.success === false) throw Error(e.error.slice(0, 160));
				if (goal(e)) return e;
			}
		};
		const done = () => until((e) => e.type === "agent_end");
		send("PRESERVE");
		await done();
		assert.equal(rows.length, 7, "unmanaged fork must pause");
		send("/ctx-takeover cut");
		await until((e) => e.method === "notify" && e.message.includes("authorized"));
		send("/ctx-continue");
		await done();
		service.check();
		assert.equal(rows.length, 8, "explicit takeover did not send");
		assert(rows.at(-1).marker && rows.at(-1).task);
		assert.equal(rows.at(-1).copies, 1, "the original task must occur only once");
		send("/ctx-continue");
		await until(e => e.method === "notify" && e.message.includes("NO_PENDING"));
		assert.equal(rows.length, 8);
		writeFileSync(join(cwd, "inflate"), "late change");
		send("PRESERVE late tools");
		await done();
		assert.equal(rows.length, 8, "late change escaped final admission");
		rmSync(join(cwd, "inflate"));
		send("/ctx-cancel");
		await until(e => e.method === "notify" && e.message.includes("WITHDRAWN"));
		const command = async (type, args = {}) => {
			child.stdin.write(JSON.stringify({ type, ...args }) + "\n");
			const response = await until((e) => e.type === "response" && e.command === type);
			assert(!response.data?.cancelled);
			return response.data;
		};
		const original = await command("get_state");
		assert(original.sessionFile && original.sessionFile !== source);
		await command("new_session");
		send("Independent workspace");
		await done();
		assert.equal(rows.length, 9);
		assert(!rows.at(-1).marker && !rows.at(-1).task);
		await command("switch_session", { sessionPath: original.sessionFile });
		send("resume");
		await done();
		service.check();
		assert.equal(rows.length, 10);
		assert(rows.at(-1).marker && rows.at(-1).task);

		// Keep the same Pi process and cwd. Only the actual selected model changes.
		target(50000);
		await command("new_session");
		writeFileSync(join(cwd, "spent.txt"), "SPENT_DOCUMENT" + " old".repeat(1500));
		writeFileSync(join(cwd, "keep.txt"), "你好世界！".repeat(500));
		writeFileSync(join(cwd, "small.txt"), "ok");
		actions.length = rows.length;
		actions.push(...["spent", "keep", "small", "small", "small"].map(name => ["read", {path:name + ".txt"}]),
			["ctx_reduce", {tags:"#3"}], undefined, undefined, undefined, undefined);
		for (const [modelId, spent, size] of [
			["gpt-4o", true, "1500"], ["gpt-4.1", false, "1500"], ["gpt-4", false, "3000"], ["gpt-4o", false, "1500"],
		]) {
			await command("set_model", { provider:"localtest", modelId });
			send("Read the next file");
			await done();
			service.check();
			const row = rows.at(-1);
			assert.deepEqual([row.model, row.spent, row.size], [modelId, spent, size]);
		}
		assert.equal(rows.length, 20);
		console.log(api, "model switch: same-family ride, cross-family recount and return passed");
		child.stdin.end();
		const [status] = await once(child, "close");
		assert.equal(status, 0);
		assert(parent.equals(readFileSync(source)));
		console.log(
			api,
			"RPC: paused, authorized, continued, late edit blocked, new and resume isolated, parent unchanged",
		);
	} finally {
		if (child && child.exitCode === null) {
			child.kill();
			await once(child, "close").catch(() => {});
		}
		service.stop();
		rmSync(cwd, { recursive: true, force: true });
	}
}
for (const api of ["openai-responses", "openai-completions"]) await scenario(api);
