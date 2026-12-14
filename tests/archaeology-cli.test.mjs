import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { start } from "./wire/provider.mjs";

const repo = resolve(import.meta.dirname, "..");

for (const api of ["openai-completions", "openai-responses"]) {
	test(
		api + " /ctx-dig: read historical evidence, verify present file, withdraw access even after resume",
		{ timeout: 45000 },
		async (t) => {
			const cwd = mkdtempSync(join(tmpdir(), "pi-dig-cli-"));
			const agent = join(cwd, "agent"),
				dir = join(cwd, "sessions");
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
			mkdirSync(dir);
			mkdirSync(agent);
			const actions = [
				["ctx_dig", { query: "FOCUS_FIX" }],
				undefined,
				undefined,
				["read", { path: "state.txt" }],
				undefined,
			];
			const service = await start({
				actions,
				observe(body) {
					const input = JSON.stringify(body.input ?? body.messages);
					const text =
						body.input?.filter((x) => x.type === "function_call_output").at(-1)?.output ??
						body.messages?.filter((x) => x.role === "tool").at(-1)?.content;
					const message = typeof text === "string" ? text : text?.map((p) => p.text).join("");
					const result = message?.includes("{") ? JSON.parse(message.slice(message.indexOf("{"))) : null;
					const source = result?.sessions?.[0]?.source;
					if (source) actions[1] = ["ctx_dig", { source, query: "OLD_RECEIPT" }];
					if (result?.entries?.[0])
						actions[2] = ["ctx_dig", { source: result.source, entry: result.entries[0].entry }];
					return {
						declared: body.tools?.some((t) => (t.name ?? t.function?.name) === "ctx_dig") ?? false,
						guided: input.includes("FOCUS_FIX") && input.includes("ctx_dig"),
						leak: /FOREIGN_CWD|UNRELATED_SAME_CWD|INTERNAL_PROMPT|OLD_REMINDER|WRONG_BRANCH/.test(input),
						found: result?.text === "OLD_RECEIPT: pending",
						live: input.includes("LIVE: complete"),
					};
				},
			});
			let pi;
			t.after(async () => {
				if (pi && pi.exitCode === null && !pi.signalCode) {
					pi.kill();
					await once(pi, "close").catch(() => {});
				}
				service.stop();
				rmSync(cwd, { recursive: true, force: true });
			});
			const put = (file, value) => writeFileSync(join(agent, file), JSON.stringify(value));
			put("models.json", {
				providers: {
					localtest: {
						api,
						baseUrl: service.url,
						apiKey: "test-local",
						models: [{ id: "probe", contextWindow: 200000, maxTokens: 4096 }],
					},
				},
			});
			put("settings.json", {
				packages: [repo],
				compaction: { enabled: false },
				retry: { enabled: false },
				lastChangelogVersion: "1.10.0",
			});
			writeFileSync(join(cwd, "state.txt"), "LIVE: complete");
			function seed(id, root, task) {
				const ts = new Date().toISOString();
				const file = join(dir, id + ".jsonl");
				const msg = (id, parentId, role, text, more = {}) => ({
					id,
					parentId,
					type: "message",
					timestamp: ts,
					message: { role, timestamp: Date.now(), content: [{ type: "text", text }], ...more },
				});
				const entries = [
					{ type: "session", id, cwd: root, version: 3, timestamp: ts },
					msg("one", null, "user", task),
					msg("two", "one", "assistant", "WRONG_BRANCH"),
					msg("three", "one", "system", "INTERNAL_PROMPT"),
					msg("four", "three", "toolResult", "OLD_RECEIPT: pending", { toolName: "read" }),
					msg("five", "four", "assistant", "Check the current state"),
					{
						id: "six",
						parentId: "five",
						type: "custom_message",
						timestamp: ts,
						content: "OLD_REMINDER",
						customType: "magic-context:ceiling-nudge",
					},
				];
				writeFileSync(file, entries.map((x) => JSON.stringify(x)).join("\n") + "\n");
				return file;
			}
			seed(randomUUID(), cwd + "-other", "FOREIGN_CWD");
			pi = spawn(
				process.execPath,
				[
					join(repo, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js"),
					"--offline",
					"--no-approve",
					"--no-context-files",
					"--no-mcp",
					"--agent-dir",
					agent,
					"--session-dir",
					dir,
					"--model",
					"localtest/probe",
					"--mode",
					"rpc",
				],
				{ env, cwd, timeout: 40000 },
			);
			pi.stderr.resume();
			const events = createInterface({ input: pi.stdout })[Symbol.asyncIterator]();
			const send = (type, args = {}) => pi.stdin.write(JSON.stringify({ type, ...args }) + "\n");
			const until = async (predicate) => {
				for (;;) {
					const step = await events.next();
					assert(!step.done, "CLI exited unexpectedly");
					const e = JSON.parse(step.value);
					if (e.type === "response" && e.success === false) throw Error(e.error);
					if (e.method === "notify" && /blocked|failed/i.test(e.message)) throw Error(e.message);
					if (predicate(e)) return e;
				}
			};
			send("get_commands");
			assert(
				(await until((e) => e.command === "get_commands")).data.commands.some(
					(x) => x.name === "ctx-dig",
				),
				"missing /ctx-dig",
			);
			send("prompt", { message: "/ctx-dig" });
			await until((e) => e.method === "notify" && e.message.includes("No readable"));
			assert.equal(service.rows.length, 0);
			// A user coming from another manager can still open this old file in
			// /resume. They should see the escape route before submitting anything.
			const prior = join(dir, "prior.jsonl");
			const timestamp = new Date().toISOString();
			writeFileSync(
				prior,
				[
					{ type: "session", id: randomUUID(), version: 3, cwd, timestamp },
					{
						type: "message",
						id: "u",
						parentId: null,
						timestamp,
						message: { role: "user", content: "UNRELATED_SAME_CWD", timestamp: Date.now() },
					},
					{
						type: "message",
						id: "a",
						parentId: "u",
						timestamp,
						message: {
							role: "assistant",
							content: [{ type: "text", text: "Previous run" }],
							provider: "localtest",
							api,
							model: "probe",
							stopReason: "stop",
							timestamp: Date.now(),
						},
					},
				]
					.map((x) => JSON.stringify(x))
					.join("\n") + "\n",
			);
			send("switch_session", { sessionPath: prior });
			let guided = false;
			await until((e) => {
				if (e.method === "notify" && e.message.includes("/ctx-dig")) guided = true;
				return e.command === "switch_session";
			});
			assert(guided, "offer a fresh Session when opening unmanaged history");
			// Pi itself can append a thinking_level_change during switch_session.
			const bytes = readFileSync(prior);
			send("prompt", { message: "/ctx-dig" });
			await until((e) => e.method === "notify" && e.message.includes("/new"));
			assert.equal(service.rows.length, 0);
			send("new_session");
			assert(!(await until((e) => e.command === "new_session")).data.cancelled);
			assert(bytes.equals(readFileSync(prior)));
			const old = seed(randomUUID(), cwd, "Task: FOCUS_FIX");
			seed(randomUUID(), cwd, "UNRELATED_SAME_CWD");
			const original = readFileSync(old);
			send("prompt", { message: "/ctx-dig FOCUS_FIX" });
			await until((e) => e.type === "agent_end");
			service.check();
			assert.equal(service.rows.length, 5);
			assert(service.rows[0].guided && service.rows[0].declared);
			assert(service.rows[3].found && service.rows[4].live);
			assert(!service.rows.some((r) => r.leak));
			send("get_state");
			const file = (await until((e) => e.command === "get_state")).data.sessionFile;
			assert.notEqual(file, old);
			const transcript = readFileSync(file, "utf8")
				.trim()
				.split("\n")
				.map((x) => JSON.parse(x));
			assert.equal(transcript.filter((e) => e.customType === "dynamite:dig").length, 1);
			assert(!transcript.some((e) => e.message?.role === "user"));
			send("new_session");
			assert(!(await until((e) => e.command === "new_session")).data.cancelled);
			send("switch_session", { sessionPath: file });
			assert(!(await until((e) => e.command === "switch_session")).data.cancelled);
			send("prompt", { message: "Ordinary followup" });
			await until((e) => e.type === "agent_end");
			service.check();
			assert.equal(service.rows.length, 6);
			assert(!service.rows[5].declared, "resuming a dig must not reactivate the temporary tool");
			send("prompt", { message: "/ctx-dig" });
			await until(
				(e) => (e.method === "notify" && e.message.includes("/new")) || e.type === "agent_start",
			).then((e) => assert.equal(e.method, "notify"));
			assert.equal(service.rows.length, 6);
			assert(original.equals(readFileSync(old)));
			assert(bytes.equals(readFileSync(prior)));
			pi.stdin.end();
			assert.equal((await once(pi, "close"))[0], 0);
		},
	);
}
