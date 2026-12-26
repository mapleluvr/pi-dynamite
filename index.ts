import { localCommand } from "./src/command.ts";
import { registerProtocol } from "./src/protocol-settings.ts";
import { protocolLabel } from "./src/protocol.ts";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { registerWorkers } from "./src/workers.ts";
import { contextSummary } from "./src/prompt.ts";
import { changeSummary, editTarget, workbenchPanel } from "./src/workbench.ts";
import { Type } from "typebox";
import { reductionText } from "./src/reduction.ts";
import {
	compact as piCompact,
	DEFAULT_COMPACTION_SETTINGS,
	getAgentDir,
	sessionEntryToContextMessages,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
	configPath,
	readConfig,
	DEFAULT_CONFIG,
	type CompressionThinkingLevel,
	type DynamiteConfig,
	writeConfig,
} from "./src/config.ts";
import type { Summarizer } from "./src/compressor.ts";
import {
	applyPanelChange,
	compressorModelChoices,
	modelReferences,
	panelCategories,
	type PanelCategory,
	type PanelRow,
} from "./src/panel.ts";
import { createPiHostView, isRetryMessage } from "./src/pi-adapter.ts";
import { registerArchaeology } from "./src/archaeology-pi.ts";
import { journalPath } from "./src/journal.ts";
import { activeRoute, registerContinuations } from "./src/continuation.ts";
import { editRouteSetting, routeCategory } from "./src/route-settings.ts";
import {
	DynamiteRuntime,
	type CompressionModelAttempt,
	type CompressionTrigger,
	type HostView,
	type NotifyLevel,
} from "./src/runtime.ts";
import {
	type CompactFn,
	makeSummarizer,
} from "./src/summarizer.ts";
import { parseTags } from "./src/tags.ts";
import { browseHistory, chooseMaterial, readOriginal } from "./src/material-dialog.ts";
import { openDynamitePanel, type PanelState } from "./src/tui-panel.ts";
import { searchableMultiSelect, searchableSelect } from "./src/tui-select.ts";
import { registerContextTools } from "./src/context-tools.ts";
import { createReduceTool, CTX_REDUCE_PARAMETERS } from "./src/tool.ts";
import { DYNAMITE_VERSION } from "./src/version.ts";

  type CompressionModel = NonNullable<
	ReturnType<ExtensionContext["modelRegistry"]["find"]>
>;

export function viewFrom(ctx: ExtensionContext, pi?: ExtensionAPI): HostView {
	const view = createPiHostView(ctx, (entry) => {
		// SAFETY: this callback receives entries from Pi's SessionManager projection;
		// EntryLike only erases fields, so the runtime object is a SessionEntry.
		return sessionEntryToContextMessages(entry as SessionEntry);
	});
	if (ctx.model) {
		const { provider, id: model, api } = ctx.model;
		view.feedbackModel = { provider, model, api };
		view.endpoint = ctx.model.baseUrl;
		view.contextWindow = ctx.model.contextWindow;
		view.maxTokens = ctx.model.maxTokens;
	}
	if (pi) {
		const active = pi.getActiveTools();
		view.canReduce = active.includes("ctx_reduce");
		view.canCompress = active.includes("ctx_compress");
		const tools = pi.getAllTools().filter(tool => active.includes(tool.name))
			.map(({ name, description, parameters }) => ({ name, description, parameters }));
		view.feedbackScope = JSON.stringify([ctx.getSystemPrompt(), active, tools]);
		view.toolDeclarations = tools;
	}
	return view;
}

function notify(
	ctx: Pick<ExtensionContext, "ui" | "mode">,
	message: string,
	level: NotifyLevel = "info",
): void {
	if (ctx.mode === "print" || ctx.mode === "json") {
		process.stderr.write("Dynamite " + message.replace(/[\u0000-\u001f\u007f]/g, " ") + "\n");
		return;
	}
	ctx.ui.notify(message, level);
}

/** The two-pane panel is a custom component, so it needs a real terminal. */
function isTui(ctx: ExtensionCommandContext): boolean {
	return ctx.mode === "tui";
}

/**
 * Selectable compressor models: only providers with configured credentials, plus
 * the session-model sentinel. A configured model is kept visible even when it is
 * no longer available, so an existing setting never silently disappears.
 */
function compressorModels(ctx: ExtensionCommandContext, current: string): string[] {
	return compressorModelChoices(ctx.modelRegistry, current);
}

async function choosePanelValue(
	ctx: ExtensionCommandContext,
	row: PanelRow,
): Promise<string | undefined> {
	// Pi highlights index zero. Enter alone must never start paid background
	// work or replace a custom value that isn't among the presets.
	const choose = async (values: readonly string[]) => {
		const choices = values.filter(value => value !== row.currentValue);
		const value = await ctx.ui.select(row.label, ["Keep: " + row.currentValue, ...choices]);
		return value !== undefined && choices.includes(value) ? value : undefined;
	};
	if (row.kind === "model") {
		const values = compressorModels(ctx, row.currentValue);
		if (!isTui(ctx)) return choose(values);
		const value = await searchableSelect(
			ctx,
			`Compression model (now ${row.currentValue})`,
			values.map((value) => ({ value, label: value })),
			{ initialValue: row.currentValue, maxVisible: 12 },
		);
		return value === row.currentValue ? undefined : value;
	}
	if (row.kind === "model-list") {
		// The ordered fallback chain holds real models only, so no sentinel here.
		const options = modelReferences(ctx.modelRegistry);
		const current =
			row.currentValue === "(none)"
				? []
				: row.currentValue.split(",").map((value) => value.trim()).filter(Boolean);
		// Keep configured fallbacks visible even when they are no longer available.
		for (const value of current)
			if (!options.includes(value)) options.unshift(value);
		if (!isTui(ctx))
			return ctx.ui.input(
				`${row.label} (comma-separated, current: ${row.currentValue})`,
				current.join(", "),
			);
		const picked = await searchableMultiSelect(
			ctx,
			`${row.label} (ordered) — ${current.length} selected`,
			options.map((value) => ({ value, label: value })),
			current,
			{ maxVisible: 12 },
		);
		if (picked === undefined) return undefined;
		// An empty selection clears the chain; the panel renders it as `(none)`.
		return picked.join(", ");
	}
	if (row.values) return choose(row.values);
	return ctx.ui.input(
		row.label,
		row.currentValue === "(none)" ? "" : row.currentValue,
	);
}

function findPanelRow(
	categories: PanelCategory[],
	categoryId?: string,
	fieldId?: string,
): PanelRow | undefined {
	return categories
		.find((category) => category.id === categoryId)
		?.rows.find((row) => row.id === fieldId);
}

/**
 * Global field search. Returns the location to reopen the panel at, or
 * undefined when the user cancelled.
 */
async function searchPanelFields(
	ctx: ExtensionCommandContext,
	categories: PanelCategory[],
): Promise<Partial<PanelState> | undefined> {
	const entries = categories.flatMap((category) =>
		category.rows.map((row) => ({ category, row })),
	);
	const label = (category: PanelCategory, row: PanelRow) =>
		`${row.kind === "readonly" ? "View " : row.kind === "link" || row.kind === "action" ? "" : "Edit "}${category.label} › ${row.label}`;
	if (!isTui(ctx)) {
		const choices = entries.map(({ category, row }) =>
			`${label(category, row)}: ${row.currentValue || "-"}`,
		);
		const picked = await ctx.ui.select("Search fields", choices);
		if (picked === undefined) return undefined;
		const match = entries[choices.indexOf(picked)];
		return match
			? {
					categoryId: match.category.id,
					fieldId: match.row.id,
					focusedPane: "fields",
				}
			: undefined;
	}
	const picked = await searchableSelect(
		ctx,
		"Search fields",
		entries.map(({ category, row }) => ({
			value: `${category.id}\u0000${row.id}`,
			label: label(category, row),
			description: row.currentValue,
		})),
		{ maxVisible: 12 },
	);
	if (!picked) return undefined;
	const [categoryId, fieldId] = picked.split("\u0000");
	return { categoryId, fieldId, focusedPane: "fields", narrowScreen: "fields" };
}

type Report = ReturnType<DynamiteRuntime["status"]>;
type Attention = ReturnType<typeof registerContinuations>["attention"];

async function runPanelAction(
	pi: ExtensionAPI, ctx: ExtensionCommandContext, runtime: DynamiteRuntime, rowId: string,
	status: Report, config: DynamiteConfig,
): Promise<void> {
	if (rowId === "history") return browseHistory(ctx, runtime, () => viewFrom(ctx, pi));
	if (rowId.startsWith("Write:")) {
		const row = status.changes.writes.find(w => w.id === rowId);
		if (!row) return;
		const { id, version, revision } = row;
		const source = runtime.localHistory(viewFrom(ctx, pi), { id, version });
		await readOriginal(ctx, "Pending Write v" + revision, source);
		const withdraw = "Withdraw this revision";
		if (await ctx.ui.select("Pending Write v" + revision, ["Keep draft", withdraw]) !== withdraw) return;
		runtime.queueNote(viewFrom(ctx, pi), { withdraw:id, version }, "workbench");
		notify(ctx, "Pending Write withdrawn. Original revision retained locally.");
		return;
	}
	if (rowId === "triggerNow") {
		const { key, preview, exposed } = status.changes;
		if (!key || preview === undefined) return;
		const details = [
			changeSummary(status),
			"Projected after: ~" + preview.toLocaleString("en-US") + " tokens.",
			...(exposed ? ["At risk: ~" + exposed.toLocaleString("en-US") + " recent GPT reasoning tokens."] : []),
			"Changes future requests. May break prompt cache. No model call.",
		].join("\n");
		const yes = "Apply ready changes";
		if (await ctx.ui.select(details, ["Cancel", yes]) !== yes) return;
		const result = runtime.flush(viewFrom(ctx, pi), key);
		notify(ctx, result.message, result.ok ? "info" : "warning");
		return;
	}
	if (rowId.startsWith("material-")) {
		const row = status.materials.find(item => "material-" + item.tag === rowId);
		if (!row) return;
		const action = await chooseMaterial(ctx, row, tag => runtime.materialSource(viewFrom(ctx, pi), row.key, tag));
		if (!action) return;
		const receipt = runtime.queueMaterial(viewFrom(ctx, pi), row.key, action);
		notify(ctx, reductionText(receipt, []), receipt.rejected.length ? "warning" : "info");
		return;
	}
	if (rowId === "reduceMessages") {
		const input = await ctx.ui.input(
			"Queue reduction · e.g. #3-5, Compaction:1 or Reasoning:4",
		);
		if (input === undefined) return;
		await queueReduction(ctx, runtime, input);
		return;
	}
	if (rowId === "resetDefaults") {
		const path = configPath(runtime.agentDir);
		const ok = await ctx.ui.confirm(
			"Reset pi-dynamite settings?",
			`Rewrite ${path} with the built-in defaults.`,
		);
		if (!ok) return;
		if (JSON.stringify(config) !== JSON.stringify(readConfig(runtime.agentDir).config)) throw Error("Settings changed. Reopen the panel.");
		writeConfig(runtime.agentDir, DEFAULT_CONFIG);
		notify(ctx, "dynamite: settings reset to defaults");
	}
}

async function editSetting(
	ctx: ExtensionCommandContext, dir: string, config: DynamiteConfig, route: ReturnType<typeof activeRoute>,
	category: string, row: PanelRow, occupancy?: number,
) {
	if (row.kind === "readonly") return;
	if (category === "route") {
		if (route) await editRouteSetting(ctx, dir, config, route, row, () => activeRoute(ctx));
		return;
	}
	if (row.kind === "target") {
		const saved = await editTarget(ctx.ui, dir, config, route, () => activeRoute(ctx), occupancy, row.id);
		if (saved) notify(ctx, "Cleanup policy: " + saved);
		return;
	}
	const value = await choosePanelValue(ctx, row);
	if (value === undefined) return;
	const latest = readConfig(dir);
	if (latest.warnings.length || JSON.stringify(latest.config) !== JSON.stringify(config))
		throw Error("Settings changed or invalid. Reopen /dynamite.");
	writeConfig(dir, applyPanelChange(config, row.id, value));
	notify(ctx, row.label + ": " + value);
}

/** Pi closes the custom panel before each native chooser, then restores focus. */
async function openPanelTui(
	pi: ExtensionAPI, ctx: ExtensionCommandContext, runtime: DynamiteRuntime, routeOnly: boolean, attention: Attention,
): Promise<void> {
	const { agentDir } = runtime;
	let state: Partial<PanelState> | undefined = routeOnly
		? { categoryId: "route", focusedPane: "fields", narrowScreen: "fields" }
		: undefined;
	while (true) {
		const view = viewFrom(ctx, pi);
		const config = runtime.config(view);
		const route = activeRoute(ctx);
		const status = runtime.status(view, config);
		const page = route && routeCategory(config, route, agentDir, status);
		const model = workbenchPanel(config, status, page, config.enabled ? attention(ctx) : undefined);
		const result = await openDynamitePanel(ctx, model, state);
		state = result.state;
		if (result.type === "back") return;
		if (result.type === "search") {
			state = await searchPanelFields(ctx, model.categories) ?? state;
			continue;
		}
		const row = findPanelRow(model.categories, result.categoryId, result.fieldId);
		if (!row || !result.categoryId) continue;
		try {
			if (result.type === "action") await runPanelAction(pi, ctx, runtime, row.id, status, config);
			else await editSetting(ctx, agentDir, config, route, result.categoryId, row, status.occupancy?.tokens);
		} catch (error) {
			notify(ctx, describe(error), "error");
		}
	}
}

/** Plain-dialog hosts keep the same editors and never require a custom component. */
async function openPanelDialog(ctx: ExtensionCommandContext, runtime: DynamiteRuntime, routeOnly: boolean) {
	const { agentDir } = runtime;
	while (true) {
		const config = runtime.config(viewFrom(ctx));
		const route = activeRoute(ctx);
		const categories = routeOnly ? [] : panelCategories(config);
		if (route) categories.splice(routeOnly ? 0 : 1, 0, routeCategory(config, route, agentDir));
		const entries = categories.flatMap(category => category.rows.map(row => ({ category, row })));
		const choices = entries.map(({ category, row }) =>
			`${category.label} › ${row.label}: ${row.currentValue || "unset"} — ${row.description}`);
		const selected = await ctx.ui.select("Dynamite settings", choices);
		if (selected === undefined) return;
		const entry = entries[choices.indexOf(selected)];
		if (!entry) return;
		try {
			await editSetting(ctx, agentDir, config, route, entry.category.id, entry.row);
		} catch (error) {
			notify(ctx, describe(error), "error");
		}
	}
}

async function openPanel(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	runtime: DynamiteRuntime,
	routeOnly: boolean,
	attention: Attention,
): Promise<void> {
	if (routeOnly && !ctx.model) return notify(ctx, "Choose a model with /model first.");
	if (!ctx.hasUI) {
		notify(ctx, `Configuration file: ${configPath(runtime.agentDir)}`);
		return;
	}
	// The two-pane panel is a custom component and needs a terminal; other hosts
	// keep the dialog path so configuration stays reachable everywhere.
	if (isTui(ctx)) await openPanelTui(pi, ctx, runtime, routeOnly, attention);
	else await openPanelDialog(ctx, runtime, routeOnly);
}

/** Shared by `/ctx-reduce` and the panel's Reduce action. */
async function queueReduction(
	ctx: ExtensionCommandContext,
	runtime: DynamiteRuntime,
	args: string,
): Promise<void> {
	const parsed = parseTags(args);
	if (parsed.targets.length === 0) {
		notify(
			ctx,
			`Nothing to queue in "${args.trim()}". Use #N (ranges like 3-5), Compaction:N, an applied Write ID or Reasoning:N.`,
			"warning",
		);
		return;
	}
	const result = runtime.reduce(parsed.targets, "user", viewFrom(ctx));
	const timing = result.accepted.length
		? " · eligible items batch across requests; /ctx-flush applies ready work now"
		: "";
	notify(
		ctx,
		reductionText(result, parsed.invalid) + timing,
		result.rejected.length || parsed.invalid.length ? "warning" : "info",
	);
}

function hostSummarizer(
	ctx: ExtensionContext,
	model: CompressionModel,
	thinkingLevel?: CompressionThinkingLevel,
): Summarizer {
	return makeSummarizer({
		model,
		thinkingLevel,
		// Session routing headers come from the live session, not from the model:
		// Pi's compaction path drops the session id (cacheRetention "none").
		sessionId: ctx.sessionManager.getSessionId(),
		// SAFETY: makeSummarizer forwards Pi's model unchanged and reads provider/id.
		// The call adapter invokes the first nine parameters supported by Pi compact.
		compact: piCompact as unknown as CompactFn,
		getAuth: () => ctx.modelRegistry.getApiKeyAndHeaders(model),
		compactionSettings: DEFAULT_COMPACTION_SETTINGS,
	});
}

function parseModelReference(
	reference: string,
	defaultProvider?: string,
): { provider: string; id: string } | undefined {
	const separator = reference.indexOf("/");
	if (separator > 0)
		return { provider: reference.slice(0, separator), id: reference.slice(separator + 1) };
	if (defaultProvider && reference.trim())
		return { provider: defaultProvider, id: reference.trim() };
	return undefined;
}

function compressionAttempt(
	ctx: ExtensionContext,
	reference: string,
	defaultProvider: string | undefined,
	thinkingLevel?: CompressionThinkingLevel,
): CompressionModelAttempt | undefined {
	const identity = parseModelReference(reference, defaultProvider);
	if (!identity) return undefined;
	const model = ctx.modelRegistry.find(identity.provider, identity.id);
	if (!model) {
		return {
			model: identity,
			summarize: async () => {
				throw new Error(`compression model ${reference} is unavailable`);
			},
		};
	}
	return {
		model: identity,
		summarize: hostSummarizer(ctx, model, thinkingLevel),
	};
}

function resolveCompressionModel(
	ctx: ExtensionContext,
	runtime: DynamiteRuntime,
	view: HostView,
): CompressionTrigger | undefined {
	const config = runtime.config(view);
	const configuredPrimary = config.compressionModel;
	let primaryReference = configuredPrimary;
	if (!primaryReference && ctx.model)
		primaryReference = `${ctx.model.provider}/${ctx.model.id}`;

	let primary: CompressionModelAttempt | undefined;
	if (primaryReference) {
		const thinkingLevel = configuredPrimary
			? config.compressionThinkingLevel
			: config.compressionThinkingLevel ?? ctx.thinkingLevel;
		primary = compressionAttempt(
			ctx,
			primaryReference,
			ctx.model?.provider,
			thinkingLevel,
		);
	}

	const fallbackReferences = [...config.compressionFallbackModels];
	if (
		config.compressionFallbackToSessionModel &&
		ctx.model &&
		!fallbackReferences.includes(`${ctx.model.provider}/${ctx.model.id}`) &&
		primaryReference !== `${ctx.model.provider}/${ctx.model.id}`
	) {
		fallbackReferences.push(`${ctx.model.provider}/${ctx.model.id}`);
	}
	const fallbacks = fallbackReferences
		.map((reference) =>
			compressionAttempt(
				ctx,
				reference,
				ctx.model?.provider,
				config.compressionThinkingLevel,
			),
		)
		.filter((attempt): attempt is CompressionModelAttempt => attempt !== undefined);

	const chain = primary ? [primary, ...fallbacks] : fallbacks;
	if (chain.length === 0) return undefined;
	const [first, ...rest] = chain;
	return {
		...first,
		fallbacks: rest,
		attemptsPerModel: config.compressionAttemptsPerModel,
	};
}

const adapterNotices = new Map<string, number>();

function notifyThrottled(
	ctx: ExtensionContext,
	message: string,
	level: NotifyLevel,
): void {
	const now = Date.now();
	const previous = adapterNotices.get(message);
	if (previous !== undefined && now - previous < 60_000) return;
	adapterNotices.set(message, now);
	notify(ctx, message, level);
}

export default function dynamite(pi: ExtensionAPI): void {
	registerDynamite(pi, getAgentDir(), undefined, fileURLToPath(import.meta.url));
}

/** An explicit host profile separates Dynamite data without relocating Pi credentials. */
export function registerDynamite(
	pi: ExtensionAPI,
	agentDir: string,
	verifyRequest?: (ctx: ExtensionContext) => void,
	workerEntry?: string,
): void {
	if (!isAbsolute(agentDir)) throw new Error("Dynamite profile requires an absolute directory");
	const runtime = new DynamiteRuntime({
		agentDir,
		version: DYNAMITE_VERSION,
		storage: "sqlite",
	});

	pi.on("session_shutdown", () => {
		// Close the Session lease; a late compressor cannot publish through it.
		runtime.shutdown();
	});

	let failure: Error | undefined;
	let managed = false;
	// Only the ordinary Pi entry can be reloaded in a child with the same profile.
	const workers = workerEntry ? registerWorkers(pi, workerEntry, ctx => runtime.config(viewFrom(ctx)),
		(ctx, message) => notify(ctx, message, "warning")) : undefined;
	const recovery = registerContinuations(pi, runtime, viewFrom, notify, workers?.status, workers?.isWorker);
	pi.on("before_provider_request", (event, ctx) => {
		try {
			verifyRequest?.(ctx);
			if (!managed) return;
			if (failure) throw failure;
			const route = activeRoute(ctx);
			if (!route) throw Error("Select a model with a known input allowance");
			const payload = recovery.admit(ctx, event.payload, route);
			workers?.admitted(payload);
			return payload;
		} catch (error) {
			recovery.blocked(ctx, error);
			workers?.blocked();
		}
	});
	pi.on("context", (event, ctx) => {
		failure = undefined;
		managed = true;
		try {
			verifyRequest?.(ctx);
			const view = viewFrom(ctx, pi);
			managed = runtime.config(view).enabled;
			if (managed) {
				failure = recovery.beforeProjection(ctx);
				if (failure) return;
			}

			const messages = runtime.onContext(
				managed ? event.messages.filter((message) => !isRetryMessage(message)) : event.messages,
				view,
				(config) => {
					if (!config.autoCompress) return undefined;
					const trigger = resolveCompressionModel(ctx, runtime, view);
					if (!trigger)
						notifyThrottled(
							ctx,
							"compression skipped: no primary, fallback, or session model is available",
							"error",
						);
					return trigger;
				},
			);
			// SAFETY: runtime projection preserves AgentMessage roles and protocol fields;
			// its structural message type only narrows the fields it inspects.
			return { messages: messages as typeof event.messages };
		} catch (error) {
			failure = Error(describe(error));
			notify(ctx, `dynamite context projection failed: ${failure.message}`, "error");
			return undefined;
		}
	});

	pi.on("session_start", (_event, ctx) => {
		const session = ctx.sessionManager;
		if (workers?.isWorker() || !session.getSessionFile() || existsSync(journalPath(agentDir, session.getSessionId()))) return;
		if (!session.getEntries().some(e => e.type === "message" && e.message.role === "assistant")) return;
		if (runtime.config(viewFrom(ctx)).enabled) {
			notify(ctx, ctx.mode === "tui"
				? "Switching context managers? Start with /new, then /ctx-dig [topic].\nYour old Session stays available for reference."
				: "If Magic Context or another manager handled this history, use /new then /ctx-dig [topic] in this directory. Keep the original Session for reference.");
		}
	});
	registerArchaeology(pi, (ctx) => {
		verifyRequest?.(ctx);
		return runtime.config(viewFrom(ctx)).enabled;
	}, recovery.acceptsInput);
	// Tool-side forecasts need the same active tool set and prompt as the request.
	registerContextTools(pi, runtime, ctx => viewFrom(ctx, pi));
	registerProtocol(pi, runtime.agentDir, notify);
	pi.registerTool({
		...createReduceTool({
			runtime,
			view: (ctx) => {
				// SAFETY: Pi invokes this adapter with the active extension tool context.
				return viewFrom(ctx as ExtensionContext);
			},
		}),
		parameters: Type.Object(
			{
				tags: Type.String({
					description: CTX_REDUCE_PARAMETERS.properties.tags.description,
				}),
				reason: Type.Optional(
					Type.String({ description: "Optional reason for this reduction." }),
				),
			},
			{ additionalProperties: false },
		),
	});

	localCommand(pi, "ctx-reduce", {
		description: "Queue messages, summaries, applied notes or eligible signed reasoning for removal",
		handler: async (args, ctx) => queueReduction(ctx, runtime, args),
	});

	localCommand(pi, "ctx-flush", {
		description: "Apply ready edits now, including pending Agent notes when a batch is ready",
		handler: async (_args, ctx) => {
			const result = runtime.flush(viewFrom(ctx));
			notify(ctx, result.message, result.ok ? "info" : "warning");
		},
	});

	localCommand(pi, "ctx-info", {
		description: "Show context usage and queue. Add --full for the ledger or a Session ID for its stored report.",
		handler: async (args, ctx) => {
			const sessionId = args.trim();
			if (!sessionId && isTui(ctx)) {
				const host = viewFrom(ctx, pi);
				const config = runtime.config(host);
				notify(ctx, contextSummary(runtime.status(host, config), config, ctx.ui.theme,
					config.enabled ? recovery.attention(ctx) : undefined) +
					(ctx.model ? "\n" + protocolLabel(ctx.model.api, config.protocolTemplates) : "") + recovery.protocolStatus(ctx));
				return;
			}
			if (sessionId && sessionId !== "--full") {
				notify(
					ctx,
					`store view for ${sessionId}\n${runtime.storeReport(sessionId)}`,
				);
				return;
			}
			notify(ctx, runtime.info(viewFrom(ctx, pi)) + recovery.protocolStatus(ctx));
		},
	});

	localCommand(pi, "dynamite", {
		description: "Open the Session workbench. Use /dynamite route for model metering and send checks.",
		handler: async (args, ctx) => openPanel(pi, ctx, runtime, args.trim() === "route", recovery.attention),
	});
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
