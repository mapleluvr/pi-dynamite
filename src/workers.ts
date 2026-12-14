import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import type { DynamiteConfig } from "./config.ts";

const tools = ["ctx_reduce", "ctx_compress", "ctx_search", "ctx_expand"];
const guidance =
	"Dynamite active management: keep live requirements, unresolved errors and evidence you still need. " +
	"Alongside normal work, batch spent tags with ctx_reduce; protected tags wait. Keep useful parts via ctx_compress. " +
	"Use ctx_search then ctx_expand with a tokenLimit to recover originals on this branch. Old reviews are historical.";
const ack = "subagent:acknowledge-extension";

type Lease = { dispose(): void };
type Registration = (options: { sessionId: string; extensions: { id: string; path: string }[] }) => Lease;

// Resolve the *loaded scheduler's* public export. No hard dependency, cwd lookup,
// registry access, or assumption that two Pi packages share node_modules.
async function registration(source: string): Promise<Registration> {
	const from = createRequire(source);
	if (realpathSync(from.resolve("pi-subagents")) !== realpathSync(source))
		throw Error("Unrecognized pi-subagents entry");
	const path = from.resolve("pi-subagents/required-child-extensions");
	const api = await import(pathToFileURL(path).href);
	if (typeof api.registerRequiredChildExtensions !== "function") throw Error("Missing child extension API");
	return api.registerRequiredChildExtensions;
}

/** A declaration is useful only if the child can also execute the tool locally.
 * A Fork may intentionally advertise its parent's declarations. */
export function missingTools(active: readonly string[], payload: unknown): string[] {
	const names = new Set<string>();
	type Tool = { name?: string; function?: { name?: string }; functionDeclarations?: { name?: string }[] };
	const body = payload as { tools?: Tool[]; config?: { tools?: Tool[] } };
	const wire = body?.tools ?? body?.config?.tools;
	if (Array.isArray(wire))
		for (const item of wire) {
			const name = item?.function?.name ?? item?.name;
			if (name) names.add(name);
			if (Array.isArray(item?.functionDeclarations))
				for (const declaration of item.functionDeclarations)
					if (declaration?.name) names.add(declaration.name);
		}
	return tools.filter((t) => !active.includes(t) || !names.has(t));
}

// Only translate the scheduler's structured, self-declared labels. No child
// output becomes an instruction, a permission or evidence of task success.
type Observation = {
	runtimeAcknowledgedExtensions?: { version?: unknown; source?: unknown; ids?: unknown };
	launchResolvedExtensions?: { required?: unknown };
};

function limits(row: Observation, workflow: boolean) {
	const info = row?.runtimeAcknowledgedExtensions;
	const ids = info?.version === 1 && info.source === "child-runtime" && Array.isArray(info.ids) ? info.ids : [];
	const problems = new Set<string>();
	for (const id of ids) {
		if (id === "pi-dynamite:blocked") problems.add("request blocked; inspect the child before retrying");
		if (id === "pi-dynamite:volatile") problems.add("in-memory only; no durable resume");
		if (typeof id === "string" && id.startsWith("pi-dynamite:limited:")) {
			const missing = id.slice("pi-dynamite:limited:".length).split("+");
			for (const name of tools) if (missing.includes(name)) problems.add(name + " unavailable");
		}
	}
	if (problems.size) return [...problems].join("; ");
	const required = row?.launchResolvedExtensions?.required;
	if (
		!ids.includes("pi-dynamite:active") &&
		(workflow || (Array.isArray(required) && required.includes("pi-dynamite")))
	)
		return "context management unconfirmed";
}

export function workerWarning(details: unknown): string | undefined {
	const data = details as { results?: Observation[]; workflowChildren?: unknown } | undefined;
	const rows = data?.results;
	if (!Array.isArray(rows)) return;
	const notices: string[] = [];
	for (const [index, row] of rows.entries()) {
		const issue = limits(row, !!data?.workflowChildren);
		if (issue) notices.push(`Worker${rows.length === 1 ? "" : " " + (index + 1)} limits: ${issue}.`);
		if (notices.length === 3 && index + 1 < rows.length) {
			notices.push("Check the remaining worker receipts.");
			break;
		}
	}
	return notices.join(" ") || undefined;
}

function canonical(path?: string) {
	try {
		if (path && isAbsolute(path)) return realpathSync(path);
	} catch {
		// Removed or inaccessible package: never attribute these tools to us.
	}
	return undefined;
}

export function registerWorkers(
	pi: ExtensionAPI,
	entry: string,
	config: (ctx: ExtensionContext) => DynamiteConfig,
	warn: (ctx: ExtensionContext, message: string) => void,
	load = registration,
) {
	let lease: Lease | undefined;
	let state = "";
	let worker = false;
	let volatile = false;
	let owner: string[] = [];
	let generation = 0;
	const stop = () => {
		generation++;
		worker = false;
		owner = [];
		lease?.dispose();
		lease = undefined;
		state = "";
	};
	pi.on("session_shutdown", stop);
	pi.on("session_start", async (_, ctx) => {
		stop();
		const current = generation;
		const all = pi.getAllTools();
		const path = (name: string) => all.find((t) => t.name === name)?.sourceInfo.path;
		// Pi also sets parentSession for an ordinary user fork. Only a child
		// runtime marker can opt in to child-specific guidance and diagnostics.
		worker = all.some((t) => t.sourceInfo.path === "<inline:pi-subagents:prompt-runtime>");
		volatile = !ctx.sessionManager.getSessionFile();
		const self = canonical(entry);
		owner = self ? tools.filter((name) => canonical(path(name)) === self) : [];
		const source = path("subagents_enable") ?? path("subagent");
		if (!source || !isAbsolute(source)) return;
		const settings = config(ctx);
		if (!settings.enabled || settings.workerPolicy === "manual") {
			state = "Worker extension selection left to pi-subagents.";
			return;
		}
		try {
			if (!self || owner.length !== tools.length) throw Error("Conflicting or missing context tools");
			const sessionId = ctx.sessionManager.getSessionId();
			const register = await load(source);
			if (current !== generation) return;
			lease = register({ sessionId, extensions: [{ id: "pi-dynamite", path: self }] });
			state = "Local Pi workers inherit Dynamite. Tool allowlists still apply.";
		} catch (error) {
			if (current !== generation) return;
			state = `Worker inheritance unavailable: ${error instanceof Error ? error.message : String(error)}. Check /ctx-check and the scheduler's required extensions.`;
			warn(ctx, state);
		}
	});
	const available = () => {
		const active = pi.getActiveTools();
		return owner.filter((name) => active.includes(name));
	};
	pi.on("before_agent_start", (event, ctx) => {
		if (worker && config(ctx).enabled && available().length === tools.length)
			event.systemPromptOptions.sections.dynamite = guidance;
	});
	pi.on("tool_result", (event, ctx) => {
		if (!lease || event.toolName !== "subagent") return;
		// pi-subagents 0.90 can turn failed launches into plain Pi errors
		// with no result details. Never infer why a child stopped from text.
		const failedLaunch = event.isError && !event.input?.action;
		const warning =
			workerWarning(event.details) ??
			(failedLaunch
				? "Worker context management unconfirmed. Check the child and prior effects before retrying."
				: undefined);
		if (!warning) return;
		warn(ctx, warning);
		// Leave structured contracts and nested tool calls intact. Attach one
		// stable diagnostic only to the human-readable foreground receipt.
		if (event.structuredContent !== undefined || event.parentToolCallId) return;
		return { content: [{ type: "text", text: "[Dynamite] " + warning + "\n" }, ...event.content] };
	});
	function acknowledge(id: string) {
		if (!worker) return;
		try {
			pi.events.emit(ack, { id });
		} catch {
			// Losing a diagnostic can never invalidate an admitted request.
		}
	}
	return {
		isWorker: () => worker,
		status: () => state,
		blocked: () => acknowledge("pi-dynamite:blocked"),
		admitted(payload: unknown) {
			if (!worker) return;
			if (volatile) acknowledge("pi-dynamite:volatile");
			try {
				const missing = missingTools(available(), payload);
				acknowledge(missing.length ? `pi-dynamite:limited:${missing.join("+")}` : "pi-dynamite:active");
			} catch {
				// A disappearing tool registry also means no observation.
			}
		},
	};
}
