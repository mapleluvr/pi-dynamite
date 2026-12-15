// Opt-in observer for a synthetic Responses session. Never store prompt text or request bodies.
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";

export function observe(input) {
	const texts = input.filter((item) => item.role === "assistant")
		.map((item) => item.content.map((part) => part.text).join(""));
	const results = input.filter((item) => item.type?.endsWith("_output"))
		.map((item) => typeof item.output === "string" ? item.output : item.output?.[0]?.text ?? "");
	return {
		hashes: texts.map((s) => createHash("sha256").update(s).digest("hex")),
		only: texts.filter((s) => /^\[#\d+\]\s*$/.test(s)).length,
		links: results.filter((s) => /^\[#\d+(?: omitted)?\] \[(?:args|call) #\d+/.test(s)).length,
	};
}

export default function (pi) {
	const log = process.env.DY_PRINT_LOG;
	if (!log) throw Error("Set DY_PRINT_LOG to the trial's requests.jsonl file");
	pi.on("before_provider_request", ({ payload }) => {
		if (!Array.isArray(payload.input)) throw Error("Expected full Responses history");
		appendFileSync(log, JSON.stringify(observe(payload.input)) + "\n");
	});
}
