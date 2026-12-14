import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeConfig } from "../src/config.ts";
import { DynamiteRuntime } from "../src/runtime.ts";
export function fixture() {
	const agentDir = mkdtempSync(join(tmpdir(), "dy-session-"));
	const entries = [];
	function add(role, content, props = {}) {
		const id = "e" + (entries.length + 1);
		entries.push({
			id,
			type: "message",
			parentId: entries.at(-1)?.id ?? null,
			message: { role, content: [{ type: "text", text: content }], ...props },
		});
	}
	const opts = { agentDir, version: "1", storage: "sqlite" };
	const host = {
		session: () => ({ sessionId: "id", cwd: agentDir, sessionFile: join(agentDir, "s.jsonl") }),
		leafId: () => entries.at(-1)?.id,
		fileEntries: () => entries,
		contextEntries: () => entries,
		toMessages: (e) => [e.message],
		notify() {},
		usage: () => ({ tokens: 1000, contextWindow: 200000 }),
		feedbackModel: { provider: "example", model: "model", api: "openai-completions" },
	};
	let rt;
	const cfg = {
		enabled: true,
		autoCompress: false,
		protectedTail: { steps: 2, tokens: 1 },
		threshold: { mode: "tokens", tokens: 90000 },
	};
	function reset() {
		rt?.shutdown();
		rt = new DynamiteRuntime(opts);
	}
	reset();
	writeConfig(agentDir, cfg);
	return {
		agentDir,
		entries,
		add,
		host,
		cfg,
		reset,
		get rt() {
			return rt;
		},
		project: () =>
			rt.onContext(
				entries.map((e) => e.message),
				host,
			),
	};
}
