import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localCommand } from "./command.ts";
import { readConfig, writeProtocolTemplate } from "./config.ts";
import { isTemplate, protocolLabel, resolveProtocol, templates, validApi, type Overrides } from "./protocol.ts";
import { dynamiteRoot } from "./store.ts";

const directory = (agentDir: string) => join(dynamiteRoot(agentDir), "protocol-notices");
const receipt = (api: string, template: string) =>
	createHash("sha256").update(JSON.stringify([1, api, template])).digest("hex") + ".json";

// The exclusive create coordinates Sessions. A notice is advisory and cannot
// fail an admitted request. Never store request content, endpoints or models.
export function protocolNotice(agentDir: string) {
	const seen = new Set<string>();
	return (api: string, overrides?: Overrides) => {
		const { template, source } = resolveProtocol(api, overrides);
		if (!template || source === "Native" || source === "User override") return;
		const name = receipt(api, template);
		if (seen.has(name)) return;
		seen.add(name);
		const dir = directory(agentDir);
		try {
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, name), JSON.stringify({ api, template }), { flag: "wx", mode: 0o600 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
			// Read-only profile: still notify once in this instance.
		}
		return "Protocol: " + protocolLabel(api, overrides) + ". Change with /ctx-protocol <template>.";
	};
}

function detected(agentDir: string) {
	const ids = new Set<string>();
	const dir = directory(agentDir);
	let files: string[];
	try { files = readdirSync(dir); } catch { return ids; }
	for (const name of files) {
		if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
		try {
			const { api, template } = JSON.parse(readFileSync(join(dir, name), "utf8"));
			if (typeof api === "string" && validApi(api) && isTemplate(template) && name === receipt(api, template))
				ids.add(api);
		} catch { /* An incomplete notice cannot change a user's override. */ }
	}
	return ids;
}

export function registerProtocol(
	pi: Pick<ExtensionAPI, "registerCommand">, agentDir: string,
	notify: (ctx: ExtensionContext, message: string, level?: "info" | "warning") => void,
) {
	localCommand(pi, "ctx-protocol", {
		description: "Inspect or set a global API template: auto, " + templates.join(", "),
		getArgumentCompletions(prefix) {
			const start = prefix.slice(0, prefix.lastIndexOf(" ") + 1);
			return [...templates, "auto", ...(start ? [] : ["list"])]
				.map(label => ({ label, value: start + label })).filter(item => item.value.startsWith(prefix));
		},
		async handler(args, ctx) {
			const current = ctx.model?.api;
			const { config } = readConfig(agentDir);
			const overrides = config.protocolTemplates;
			const error = config.profileErrors?.find(e => !e.route && (e.protocolApi === undefined || e.protocolApi === current));
			if (error && !args) return notify(ctx, error.message, "warning");
			if (args === "list") {
				const ids = new Set([...templates, "oai-responses-ws", ...detected(agentDir), ...Object.keys(overrides ?? {})]);
				if (current) ids.add(current);
				return notify(ctx, [...ids].sort().map(api => protocolLabel(api, overrides)).join("\n"));
			}
			if (!args) return notify(ctx, (current ? protocolLabel(current, overrides) : "No active model") +
				"\n/ctx-protocol [api] <auto | " + templates.join(" | ") + "> · Global");
			const [first, second] = args.split(/\s+/);
			const api = second ? first : current;
			const value = second ?? first;
			if (!api || !validApi(api) || (value !== "auto" && !isTemplate(value)))
				return notify(ctx, "Select an API via /model or use /ctx-protocol <api> <template>.", "warning");
			try {
				const saved = writeProtocolTemplate(agentDir, api, value);
				notify(ctx, "Saved: " + protocolLabel(api, saved) + ". Applies to the next request in every Session.");
			} catch (error) {
				notify(ctx, (error as NodeJS.ErrnoException).code === "EEXIST" ?
					"Settings busy. Retry; if this persists check dynamite/config.json.writing after all writers stop." :
					"Cannot save global template. Check dynamite/config.json and retry.", "warning");
			}
		},
	});
}
