import { isTemplate, validApi } from "./protocol.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseTags } from "./tags.ts";

// Keep parsing ahead of host access: even inspecting a Session can open its journal.
const usage = {
	"ctx-dig": "[topic]",
	"ctx-reduce": "<tags> (e.g. #3-8,Compaction:2,Reasoning:12 or Write:<uuid>)",
	"ctx-check": "[--full]",
	"ctx-protocol": "[list | [api] <template | auto>]",
	"ctx-info": "[--full | session-id]",
	"ctx-takeover": "cut",
	dynamite: "[route]",
	"ctx-flush": "",
	"ctx-continue": "",
	"ctx-cancel": "",
	"ctx-tokenizer": "",
};

function valid(name: keyof typeof usage, args: string) {
	switch (name) {
		case "ctx-dig":
			return !args.startsWith("-") && args.length <= 512;
		case "ctx-reduce": {
			const parsed = parseTags(args);
			return parsed.targets.length > 0 && !parsed.invalid.length;
		}
		case "ctx-protocol": {
			if (!args || args === "list") return true;
			const parts = args.split(/\s+/);
			const value = parts.at(-1);
			return (parts.length === 1 || parts.length === 2 && validApi(parts[0])) &&
				(value === "auto" || isTemplate(value));
		}
		case "ctx-check":
			return !args || args === "--full";
		case "ctx-info":
			return !args || args === "--full" || /^[\w][\w.-]*$/.test(args);
		case "ctx-takeover":
			return args === "cut";
		case "dynamite":
			return !args || args === "route";
		default:
			return !args;
	}
}

export function localCommand(
	pi: Pick<ExtensionAPI, "registerCommand">,
	name: keyof typeof usage,
	definition: Parameters<ExtensionAPI["registerCommand"]>[1],
) {
	pi.registerCommand(name, {
		...definition,
		async handler(input, ctx) {
			const args = input.trim();
			const help = /(?:^|\s)(?:--help|-h)(?:\s|$)/.test(args);
			if (!help && valid(name, args)) return definition.handler(args, ctx);
			const text = [("Usage: /" + name + " " + usage[name]).trim(), definition.description].join("\n");
			if (ctx.mode === "print" || ctx.mode === "json") process.stderr.write(text + "\n");
			else ctx.ui.notify(text, help ? "info" : "warning");
		},
	});
}
