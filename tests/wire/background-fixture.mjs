// Integration fixture, loaded explicitly in the isolated parent Pi only.
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

export default function background(pi) {
	function rpc(method, params) {
		return new Promise((resolve, reject) => {
			const requestId = randomUUID();
			const off = pi.events.on("subagents:rpc:v1:reply:" + requestId, (reply) => {
				clearTimeout(deadline);
				off();
				if (!reply.success) reject(Error(JSON.stringify(reply.error)));
				else resolve(reply.data);
			});
			const deadline = setTimeout(() => {
				off();
				reject(Error("missing RPC reply " + method));
			}, 9000);
			pi.events.emit("subagents:rpc:v1:request", { version: 1, requestId, method, params });
		});
	}
	let launched = false;
	pi.on("agent_end", async () => {
		if (launched) return;
		launched = true;
		async function wait(start) {
			const id = start.details?.async?.runId ?? start.details?.runId ?? start.details?.async?.id;
			if (!id) throw Error(JSON.stringify(start).slice(0, 1350));
			for (let i = 0; i < 52; i++) {
				await pause(320);
				const data = await rpc("status", { id });
				if (data.details?.lifecycleStatus?.processTerminal?.state !== "observed") continue;
				const file = readdirSync(tmpdir(), { recursive: true }).find((p) => p.endsWith(join(id, "status.json")));
				if (!file) throw Error("Missing isolated status for " + id);
				const row = JSON.parse(readFileSync(join(tmpdir(), file), "utf8"));
				if (row.runId === id && row.processTerminal?.state === "observed") return row;
			}
			throw Error("No terminal proof " + id);
		}
		try {
			const a = await wait(
				await rpc("spawn", {
					agent: "dynamite-worker",
					task: "CHILD FIXTURE",
					model: "dyfixture/small",
					context: "fresh",
				}),
			);
			writeFileSync("async-first.json", JSON.stringify(a));
			const b = await wait(await rpc("resume", { id: a.runId, message: "RESUME_FIXTURE" }));
			writeFileSync("async-second.json", JSON.stringify(b));
		} catch (e) {
			console.error("BACKGROUND", e.message);
		}
	});
}
