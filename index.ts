import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { registerWorkers } from "./src/workers.ts";
import { contextSummary } from "./src/prompt.ts";
import { feedbackFor } from "./src/feedback.ts";
import { Type } from "typebox";
import { reductionText } from "./src/vendor/step-feedback.js";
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
	statusCategory,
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
import { openDynamitePanel, type PanelState } from "./src/tui-panel.ts";
import { searchableMultiSelect, searchableSelect } from "./src/tui-select.ts";
import { registerContextTools } from "./src/context-tools.ts";
import { createReduceTool } from "./src/tool.ts";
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
	}
	if (pi) {
		const active = pi.getActiveTools();
		view.canReduce = active.includes("ctx_reduce");
		const tools = pi.getAllTools().filter(tool => active.includes(tool.name))
			.map(({ name, description, parameters }) => ({ name, description, parameters }));
		view.feedbackScope = JSON.stringify([ctx.getSystemPrompt(), active, tools]);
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
	if (row.inactive) return;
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
	if (row.id === "thresholdTokens" && row.values) {
		const custom = "Custom…";
		const value = await choose([...row.values, custom]);
		if (value !== custom) return value;
		const input = await ctx.ui.input("Fixed target in tokens (e.g. 225000 or 225k)", row.currentValue);
		return input?.trim() || undefined;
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
		`${category.label} › ${row.label}`;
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
			description:
				row.kind === "action" || row.kind === "readonly"
					? ""
					: row.inactive
						? "(inactive)"
						: row.currentValue,
		})),
		{ maxVisible: 12 },
	);
	if (!picked) return undefined;
	const [categoryId, fieldId] = picked.split("\u0000");
	return { categoryId, fieldId, focusedPane: "fields" };
}

/** Status-category actions. Each one mirrors its slash command. */
async function runPanelAction(
	ctx: ExtensionCommandContext,
	runtime: DynamiteRuntime,
	rowId: string,
): Promise<void> {
	if (rowId === "triggerNow") {
		const result = runtime.flush(viewFrom(ctx));
		notify(ctx, result.message, result.ok ? "info" : "warning");
		return;
	}
	if (rowId === "reduceMessages") {
		const input = await ctx.ui.input(
			"Reduce",
			"message tags, for example #3-5 or Compaction:1",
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
		writeConfig(runtime.agentDir, DEFAULT_CONFIG);
		notify(ctx, "dynamite: settings reset to defaults");
	}
}

/**
 * Two-pane loop for TUI hosts. The panel closes before any value dialog opens,
 * then reopens at the state it returned, so the user lands back where they were.
 */
async function openPanelTui(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	runtime: DynamiteRuntime,
	routeOnly: boolean,
): Promise<void> {
	const { agentDir } = runtime;
	let state: Partial<PanelState> | undefined = routeOnly
		? { categoryId: "route", focusedPane: "fields", narrowScreen: "fields" }
		: undefined;
	while (true) {
		const view = viewFrom(ctx, pi);
		const config = runtime.config(view);
		const route = activeRoute(ctx);
		const categories = panelCategories(config);
		if (route) categories.splice(1, 0, routeCategory(config, route, agentDir));
		categories.push(statusCategory(runtime.status(view)));
		const result = await openDynamitePanel(
			ctx,
			{
				title: "pi-dynamite",
				subtitle: configPath(agentDir),
				categories,
			},
			state,
		);
		state = result.state;
		if (result.type === "back") return;
		if (result.type === "search") {
			const jump = await searchPanelFields(ctx, categories);
			if (jump) state = jump;
			continue;
		}
		const row = findPanelRow(categories, result.categoryId, result.fieldId);
		if (!row) continue;
		if (result.type === "action") {
			await runPanelAction(ctx, runtime, row.id);
			continue;
		}
		if (route && result.categoryId === "route") {
			try {
				await editRouteSetting(ctx, agentDir, config, route, row, () => activeRoute(ctx));
			} catch (error) {
				notify(ctx, describe(error), "error");
			}
			continue;
		}
		const value = await choosePanelValue(ctx, row);
		if (value === undefined) continue;
		try {
			const next: DynamiteConfig = applyPanelChange(config, row.id, value);
			writeConfig(agentDir, next);
			notify(ctx, `${row.label}: ${value}`);
		} catch (error) {
			notify(ctx, `dynamite: ${describe(error)}`, "error");
		}
	}
}

/** Plain-dialog loop for RPC/JSON/print hosts, where custom components do not run. */
async function openPanelDialog(
	ctx: ExtensionCommandContext,
	runtime: DynamiteRuntime,
	routeOnly: boolean,
): Promise<void> {
	const { agentDir } = runtime;
	while (true) {
		const config = runtime.config(viewFrom(ctx));
		const route = activeRoute(ctx);
		const categories = routeOnly ? [] : panelCategories(config);
		if (route) categories.splice(routeOnly ? 0 : 1, 0, routeCategory(config, route, agentDir));
		const entries = categories.flatMap((category) =>
			category.rows.map((row) => ({ category, row })),
		);
		const choices = entries.map(
			({ category, row }) =>
				`${category.label} › ${row.label}: ${row.currentValue || "unset"} — ${row.description}`,
		);
		const selected = await ctx.ui.select("Dynamite settings", choices);
		if (selected === undefined) return;

		const entry = entries[choices.indexOf(selected)];
		if (!entry) return;
		if (route && entry.category.id === "route") {
			try {
				await editRouteSetting(ctx, agentDir, config, route, entry.row, () => activeRoute(ctx));
			} catch (error) {
				notify(ctx, describe(error), "error");
			}
			continue;
		}
		const value = await choosePanelValue(ctx, entry.row);
		if (value === undefined) continue;

		try {
			const next: DynamiteConfig = applyPanelChange(
				config,
				entry.row.id,
				value,
			);
			writeConfig(agentDir, next);
			notify(ctx, `${entry.row.label}: ${value}`);
		} catch (error) {
			notify(ctx, `dynamite: ${describe(error)}`, "error");
		}
	}
}

async function openPanel(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	runtime: DynamiteRuntime,
	routeOnly: boolean,
): Promise<void> {
	if (routeOnly && !ctx.model) return notify(ctx, "Choose a model with /model first.");
	if (!ctx.hasUI) {
		notify(ctx, `Configuration file: ${configPath(runtime.agentDir)}`);
		return;
	}
	// The two-pane panel is a custom component and needs a terminal; other hosts
	// keep the dialog path so configuration stays reachable everywhere.
	if (isTui(ctx)) await openPanelTui(pi, ctx, runtime, routeOnly);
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
			`Nothing to queue in "${args.trim()}". Use #N (ranges like 3-5) or Compaction:N.`,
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
	registerContextTools(pi, runtime, viewFrom);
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
					description:
						'Raw message ordinals (#12,15-17) or stored blocks (Compaction:2); multiple values are comma-separated.',
				}),
				reason: Type.Optional(
					Type.String({ description: "Optional reason for this reduction." }),
				),
			},
			{ additionalProperties: false },
		),
	});

	pi.registerCommand("ctx-reduce", {
		description: "Queue raw messages or stored compaction blocks for removal",
		handler: async (args, ctx) => queueReduction(ctx, runtime, args),
	});

	pi.registerCommand("ctx-flush", {
		description: "Apply ready blocks and queued reductions now",
		handler: async (_args, ctx) => {
			const result = runtime.flush(viewFrom(ctx));
			notify(ctx, result.message, result.ok ? "info" : "warning");
		},
	});

	pi.registerCommand("ctx-info", {
		description: "Show context usage and queue. Add --full for the ledger or a Session ID for its stored report.",
		handler: async (args, ctx) => {
			const sessionId = args.trim();
			if (!sessionId && isTui(ctx)) {
				const host = viewFrom(ctx, pi);
				const config = runtime.config(host);
				const counter = config.enabled ? feedbackFor(config, host.feedbackModel, runtime.agentDir) : undefined;
				const text = counter?.countText
					? counter.family
					: counter?.issue === "asset missing" ? "Estimate · /ctx-tokenizer" : counter?.status;
				notify(ctx, contextSummary(runtime.status(host), config, ctx.ui.theme, text));
				return;
			}
			if (sessionId && sessionId !== "--full") {
				notify(
					ctx,
					`store view for ${sessionId}\n${runtime.storeReport(sessionId)}`,
				);
				return;
			}
			notify(ctx, runtime.info(viewFrom(ctx, pi)));
		},
	});

	pi.registerCommand("dynamite", {
		description: "Configure context management. Use /dynamite route for current model metering.",
		handler: async (args, ctx) => openPanel(pi, ctx, runtime, args.trim() === "route"),
	});
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
