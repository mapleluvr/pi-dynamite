import { PrefixCache } from "./cache.mjs";
import { start } from "./provider.mjs";
import { billedPromptTokens } from "../../src/accounting.ts";
import { rmdirSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
const root = fileURLToPath(new URL("../../", import.meta.url));
const total = (rows, k) => rows.reduce((n, r) => n + r[k], 0);
function observer(api, review, opts) {
	const url = api === "openai-responses" ? "/v1/responses" : "/v1/chat/completions";
	const oracle = new PrefixCache(opts),
		first = [];
	let tick = 0,
		previous = [];
	return function observe(body) {
		const items = (body.messages ?? body.input).filter(
			(x) => x.role === "tool" || x.type === "function_call_output",
		);
		const calls = (body.messages ?? body.input).flatMap(x =>
			x.type === "function_call" ? [x.call_id] : (x.tool_calls ?? []).map(c => c.id));
		assert.deepEqual(calls.sort(), items.map(x => x.tool_call_id ?? x.call_id).sort());
		const results = items
			.map((x) => x.content ?? x.output)
			.map((x) => (typeof x === "string" ? x : x.map((v) => v.text).join("")));
		const text = results.join(" "),
			last = results.at(-1) ?? "";
		const step = last.match(/\[step #\d+ \+(\d+) tok; output (\d+); results [^\]]+ ~(\d+)\]/);
		const deltas = [];
		let i = 0;
		const shadow = structuredClone(body);
		for (const item of shadow.messages ?? shadow.input) {
			if (item.role !== "tool" && item.type !== "function_call_output") continue;
			const old = previous[i],
				current = results[i];
			const key = item.role === "tool" ? "content" : "output";
			if (old !== undefined && current !== old) {
				const remove = (s) => s.replace(/\[review [^\]]+\]\s*/g, "");
				const reviewOnly = remove(current) === remove(old) && old.includes("[review ");
				deltas.push({
					tag: 3 + 2 * i,
					reviewOnly,
					old: old.match(/\[review [^\]]+\]/)?.[0],
					new: current.match(/\[review [^\]]+\]/)?.[0],
				});
			}
			if (first[i] === undefined) first[i] = structuredClone(item[key]);
			if (review) item[key] = first[i];
			i++;
		}
		previous = results;
		// Counterfactual: freeze only the tool outputs of the all-read review scenario.
		// Never fed back. Observe the *same* incoming requests and new annotations.
		const shadowBill = oracle.request(url, shadow, "shadow", ++tick);
		return {
			review: /\[review /i.test(text),
			source: text.includes("start-of-evidence-1!"),
			omitted: text.includes("[#3 omitted]"),
			linked: text.includes("[#3 omitted] [call #2]"),
			folded: (body.messages ?? body.input).filter(x =>
				x.role === "user" && JSON.stringify(x.content).includes("[completed tools #2: 1:read -> #3;")).length,
			inventedSpeech: (body.messages ?? body.input).some(
				(x) => x.role === "assistant" && JSON.stringify(x.content ?? "").includes("[#2 omitted]"),
			),
			step: step?.slice(1).map(Number),
			results: items.length,
			deltas,
			shadowHit: shadowBill.hit,
			shadowFresh: shadowBill.fresh,
		};
	};
}
const rootFixture = mkdtempSync(join(tmpdir(), "dy-wire-"));
process.on("exit", () => rmdirSync(rootFixture));
export async function run({
	api,
	scenario,
	review = false,
	reduce = false,
	target = 200000,
	enabled = true,
	steps = 10,
	ttl = Infinity,
}) {
	const actions = Array.from({ length: steps }, (_, i) =>
		reduce && i === 3 ? ["ctx_reduce", { tags: reduce === "result" ? "#3" : "#2-3" }] : ["read", { path: "material-" + (i + 1) + ".txt" }],
	);
	// Pi sends cwd even with a custom system prompt. Reuse the PATH, isolate the contents.
	const cwd = join(rootFixture, "sandbox"),
		agent = join(cwd, "agent"),
		session = join(cwd, "s.jsonl");
	mkdirSync(cwd);
	let server;
	try {
		const cacheOptions = { enabled, ttl };
		server = await start({ actions, observe: observer(api, review && !reduce, cacheOptions), cacheOptions });
		mkdirSync(join(agent, "dynamite"), { recursive: true });
		const save = (file, x) => writeFileSync(join(agent, file), JSON.stringify(x));
		save("settings.json", {
			compaction: { enabled: false },
			retry: { enabled: false },
			lastChangelogVersion: "1.10.0",
		});
		save("models.json", {
			providers: {
				localtest: {
					api,
					baseUrl: server.url,
					apiKey: "test-local",
					models: [{ id: "probe", contextWindow: 272000, maxTokens: 4096 }],
				},
			},
		});
		save("dynamite/config.json", {
			tokenProfiles: [
				{ provider: "localtest", model: "probe", api, encoding: "o200k_base" },
			],
			autoCompress: false,
			reviewTools: review,
			threshold: { mode: "tokens", tokens: target },
			protectedTail: { steps: 2, tokens: 1 },
		});
		for (let i = 1; i <= steps; i++)
			writeFileSync(
				join(cwd, "material-" + i + ".txt"),
				"start-of-evidence-" + i + "! " + "hi ".repeat(9000),
			);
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
			"read,ctx_reduce",
			"--system-prompt",
			"Read the materials and check their order.",
			"--model",
			"localtest/probe",
			"--session",
			session,
			"--print",
			"Review fixture. " + " note".repeat(1500),
		];
		const child = spawn(process.execPath, args, { cwd, env, timeout: 180000 });
		child.stdin.end();
		let err = "";
		child.stdout.resume();
		child.stderr.on("data", (d) => (err += d));
		const [code] = await once(child, "close");
		server.check();
		assert.equal(code, 0, err.slice(-500));
		const rows = server.rows;
		const messages = readFileSync(session, "utf8")
			.trim()
			.split("\n")
			.map(JSON.parse)
			.map((x) => x.message)
			.filter(Boolean);
		const answers = messages.filter((m) => m.role === "assistant"),
			results = messages.filter((m) => m.role === "toolResult");
		assert.equal(rows.length, steps + 1);
		assert.equal(answers.length, rows.length);
		assert.equal(results.length, steps);
		assert(results.every((r) => !r.isError));
		assert.equal(rows[0].hit, 0);
		assert(rows[1].source);
		let hints = 0;
		for (const [i, r] of rows.entries()) {
			const u = answers[i].usage;
			assert.equal(r.results + r.folded, i);
			if (reduce !== true) assert.equal(r.folded, 0);
			if (!review || reduce) assert.equal(r.shadowHit, r.hit);
			assert.deepEqual([u.input, u.cacheRead, u.cacheWrite, u.output], [r.fresh, r.hit, 0, 64]);
			assert.equal(billedPromptTokens(u), r.total);
			assert.equal(u.totalTokens, r.total + 64);
			if (r.step) {
				const growth = rows[i - 1].total - rows[i - 2].total;
				assert.deepEqual(r.step, [growth, 64, growth - 64]);
				hints++;
			}
		}
		assert(hints > 0, "Step feedback not carried");
		const report = {
			api,
			scenario,
			hit: total(rows, "hit"),
			fresh: total(rows, "fresh"),
			total: total(rows, "total"),
			shadowFresh: total(rows, "shadowFresh"),
			hints,
			rows,
		};
		if (process.env.DY_REPORT_DIR)
			writeFileSync(
				join(process.env.DY_REPORT_DIR, api + "-" + scenario + ".json"),
				JSON.stringify(report, null, 2) + "\n",
			);
		console.log(
			JSON.stringify({
				...report,
				rows: rows.map((r) => [r.n, r.changed, r.hit, r.fresh, +r.review, +r.omitted]),
			}),
		);
		return report;
	} finally {
		server?.stop();
		rmSync(cwd, { recursive: true, force: true });
	}
}
