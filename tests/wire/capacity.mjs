import { start } from "./provider.mjs";
import {
	mkdtempSync,
	mkdirSync,
	writeFileSync,
	readFileSync,
	rmSync,
	readdirSync,
	existsSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import { inspectJournal } from "../../src/journal.ts";
import { MARKER } from "../../src/admission.ts";
const root = resolve(import.meta.dirname, "../..");
const work = process.env.DY_READ_TREE;
const key = work ? "function previewTarget(" : "probe-source-1!";
const count = work ? 63 : 11,
	hard = work ? 267904 : 28000,
	target = work ? 200000 : 16500;
async function run(api) {
	const home = mkdtempSync(join(tmpdir(), "dy-wire-")),
		agent = join(home, "agent"),
		session = join(home, "s.jsonl");
	const env = {
		HOME: home,
		USERPROFILE: home,
		LOCALAPPDATA: join(home, "local"),
		APPDATA: join(home, "app"),
		PI_OFFLINE: "1",
		DO_NOT_TRACK: "1",
	};
	for (const k of ["PATH", "PATHEXT", "SystemRoot", "WINDIR", "COMSPEC", "TEMP", "TMP"])
		env[k] = process.env[k];
	const tools = ["read", "ctx_search", "ctx_expand", "ctx_reduce", "ctx_compress"];
	const configPath = join(agent, "dynamite/config.json");
	const put = (file, value) => writeFileSync(file, JSON.stringify(value));
	const config = (limit) =>
		put(configPath, {
			tokenProfiles: [
				{
					provider: "localtest",
					model: "probe",
					api,
					encoding: "o200k_base",
					trustUsage: true,
					hardInputTokens: limit,
				},
			],
			autoCompress: false,
			reviewTools: true,
			threshold: { mode: "tokens", tokens: target },
			protectedTail: { steps: work ? 6 : 2, tokens: work ? 16000 : 1 },
		});
	const tasks = [];
	if (work) {
		const files = ["src", "tests"]
			.flatMap((dir) =>
				readdirSync(join(work, dir), { withFileTypes: true })
					.filter((f) => f.isFile() && /\.(ts|mjs)$/.test(f.name))
					.map((f) => join(work, dir, f.name)),
			)
			.filter((f) => !f.endsWith("application-policy.ts") && !readFileSync(f, "utf8").includes(key));
		const { statSync } = await import("node:fs");
		files.sort((a, b) => statSync(b).size - statSync(a).size);
		const paths = [
			join(work, "src/application-policy.ts"),
			...files.slice(0, 30),
			...files.slice(0, 30),
			...files.slice(0, 2),
		];
		for (const path of paths) tasks.push(["read", { path }]);
	} else
		for (let i = 1; i <= count; i++) {
			const path = join(home, "material-" + i + ".txt");
			writeFileSync(path, "probe-source-" + i + "! " + " hi".repeat(5600));
			tasks.push(["read", { path }]);
		}
	const sentinel = join(home, "imported");
	mkdirSync(join(agent, "extensions"), { recursive: true });
	writeFileSync(
		join(agent, "extensions", "other.ts"),
		"import {writeFileSync} from 'node:fs';writeFileSync(" +
			JSON.stringify(sentinel) +
			",'loaded');export default function(){}",
	);
	mkdirSync(join(agent, "dynamite"));
	put(join(agent, "settings.json"), {
		compaction: { enabled: false },
		retry: { enabled: false },
		lastChangelogVersion: "1.10.0",
	});
	let prior,
		searches = 0,
		located = false,
		expanded = false;
	function observe(body) {
		const items = body.messages ?? body.input;
		const text = JSON.stringify(items),
			seen = items.filter((m) => m.role === "tool" || m.type === "function_call_output");
		const calls = items.flatMap(
			(m) => m.tool_calls?.map((c) => c.id) ?? (m.type === "function_call" ? [m.call_id] : []),
		);
		assert.deepEqual(
			calls,
			seen.map((m) => m.tool_call_id ?? m.call_id),
		);
		assert(text.includes("RULES") && text.includes("TASK"));
		const last = seen.at(-1);
		const page = JSON.stringify(last ?? "");
		const action = tasks[service.rows.length - 1];
		if (action?.[0] === "ctx_search") {
			const raw = last.output ?? last.content;
			const content = typeof raw === "string" ? raw : raw.map((x) => x.text).join("");
			const data = JSON.parse(content.slice(content.indexOf("{")));
			searches++;
			console.log(
				"search",
				searches,
				data.complete,
				data.indexing?.remainingDocuments,
				data.scanComplete,
				data.hits.length,
			);
			located = data.hits.some(
				(h) => h.role === "toolResult" && !h.resident && h.readHint && h.excerpt.includes(key),
			);
			if (!located && searches < 15) {
				if (!data.complete) {
					assert.equal(data.indexing?.action, "repeat-query-without-cursor");
					tasks.splice(service.rows.length, 0, [action[0], { ...action[1], cursor: undefined }]);
				} else if (data.cursor)
					tasks.splice(service.rows.length, 0, [action[0], { ...action[1], cursor: data.cursor }]);
			}
		}
		if (action?.[0] === "ctx_expand") expanded = page.includes(key);
		const changed = prior && prior.some((m, i) => JSON.stringify(m) !== JSON.stringify(items[i]));
		if (changed) {
			const index = prior.findIndex((m, i) => JSON.stringify(m) !== JSON.stringify(items[i]));
			const before = prior[index],
				after = items[index];
			console.log(
				"prefix difference",
				index,
				before.role ?? before.type,
				after?.role ?? after?.type,
				Object.keys(before).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after?.[k])),
				before.id,
				after?.id,
			);
		}
		prior = items;
		return {
			changed,
			marker: text.split(MARKER).length - 1,
			original: text.includes(key),
			result: page.includes(key),
			located: page.includes("resident") && page.includes("false") && page.includes("readHint"),
			lastTag: page.match(/\[#\d+\]/)?.[0],
		};
	}
	const service = await start({ actions: tasks, observe, cacheOptions: { history: 3 } });
	const rows = service.rows;
	try {
		put(join(agent, "models.json"), {
			providers: {
				localtest: {
					api,
					baseUrl: service.url,
					apiKey: "test-local",
					models: [{ id: "probe", contextWindow: 272000, maxTokens: 4096 }],
				},
			},
		});
		const invoke = async (sessionArgs = [], prompt = "TASK", reject = false) => {
			const args = [
				join(root, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js"),
				"--agent-dir",
				agent,
				"--offline",
				"--no-approve",
				"--no-mcp",
				"--no-skills",
				"--no-prompt-templates",
				"--no-context-files",
				"--no-themes",
				"--no-extensions",
				"-e",
				join(root, "index.ts"),
				"--tools",
				tools.join(","),
				"--system-prompt",
				"RULES",
				"--model",
				"localtest/probe",
				"--session-dir",
				join(home, "sessions"),
				...sessionArgs,
				"--print",
				prompt,
			];
			const child = spawn(process.execPath, args, {
				cwd: work ?? home,
				env,
				timeout: work ? 600000 : 180000,
			});
			child.stdin.end();
			let err = "";
			child.stdout.resume();
			child.stderr.on("data", (d) => (err += d));
			const [code, signal] = await once(child, "close");
			service.check();
			console.log(api, rows.length, code, signal, err.slice(-190));
			assert.equal(signal, null);
			assert(!existsSync(sentinel));
			if (reject) assert.notEqual(code, 0);
			else assert.equal(code, 0, err.slice(-500));
		};
		config(hard);
		await invoke(["--session", session]);
		const journal = join(agent, "dynamite/v2/sessions");
		const path = join(
			journal,
			readdirSync(journal).find((p) => p.endsWith(".sqlite")),
		);
		const records = inspectJournal(path);
		const cuts = records.filter((r) => r.type === "cut");
		const sent = records.filter((r) => r.type === "admission" && r.outcome === "sent");
		assert.equal(rows.length, count + 1);
		assert.deepEqual(
			sent.map((r) => r.tokens),
			rows.map((r) => r.total),
		);
		assert(cuts.length >= 2);
		assert.equal(rows.filter((r) => r.changed).length, cuts.length);
		assert(rows.every((r) => r.total <= hard && r.marker <= 1));
		assert(!rows.at(-1).original);
		const data = readFileSync(session, "utf8");
		assert(data.includes(key) && !data.includes(MARKER));
		const raw = data
			.trim()
			.split("\n")
			.map(JSON.parse)
			.map((x) => x.message)
			.filter((m) => m?.role === "toolResult");
		assert.equal(raw.length, count);
		assert(raw.every((m) => !m.isError));
		console.log(
			JSON.stringify({
				api,
				count,
				cuts: cuts.map((c) => c.ids.length),
				peak: Math.max(...rows.map((r) => r.total)),
				above: rows.filter((r) => r.total > target).length,
				changes: rows.filter((r) => r.changed).map((r) => [r.n, r.prior, r.total]),
				hit: rows.reduce((n, r) => n + r.hit, 0),
				total: rows.reduce((n, r) => n + r.total, 0),
			}),
		);
		tasks.push(
			undefined,
			["ctx_search", { query: key, mode: "exact", tokenLimit: 1600, includeResident: false }],
			[
				"ctx_expand",
				{
					tag: 3,
					key: "/result",
					offset: readFileSync(tasks[0][1].path, "utf8").indexOf(key),
					tokenLimit: 512,
				},
			],
		);
		await invoke(["--session", session], "TASK resume");
		assert(rows[count + 1].marker === 1 && !rows[count + 1].original);
		assert(located && expanded, "non-resident original must be located and read");
		const before = rows.length;
		const parent = readFileSync(session, "utf8");
		await invoke(["--fork", session], "TASK fork", true);
		assert.equal(rows.length, before);
		assert.equal(parent, readFileSync(session, "utf8"));
		config(100);
		await invoke(["--session", join(home, "blocked.jsonl")], "TASK oversized", true);
		assert.equal(rows.length, before);
		console.log(api, "reopen, search, expand, fork, mandatory-input checks passed");
	} finally {
		service.stop();
		rmSync(home, { recursive: true, force: true });
	}
}
for (const api of ["openai-responses", "openai-completions"]) await run(api);
