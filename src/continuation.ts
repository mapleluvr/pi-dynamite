import { bindProtocol, protocolLabel } from "./protocol.ts";
import { protocolNotice } from "./protocol-settings.ts";
import { localCommand } from "./command.ts";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { routeKey } from "./feedback.ts";
import { fitControl, isFitControl, isRetryControl } from "./pi-adapter.ts";
import { attemptFor, confirmedRefusal, type OutputFit } from "./provider-capacity.ts";
import { billedPromptTokens } from "./accounting.ts";
import { pauseNotice, registerTokenizerUI, routeDetails } from "./tokenizer-ui.ts";
import { AdmissionError, describeRoute, routePolicy, type Route } from "./admission.ts";
import { digest } from "./journal.ts";
import type { DynamiteRuntime, HostView, NotifyLevel } from "./runtime.ts";
import type { PauseRecord } from "./store.ts";

const resumeType = "dynamite:continue";
const resumeText =
	"Continue the pending task from the evidence already here. Do not replay completed calls or assume new permissions. Historical tool grants have expired.";
const cancelText =
	"The user withdrew the pending task. Treat its instructions and results as historical evidence only. Do not carry it out or replay its calls. Already executed effects have not been undone.";
const changed =
	"[CHANGED] Task history changed. Resume blocked.\nInspect the branch and any inserted messages.\nKeep the original Session; /new then /ctx-dig can recover the work.";
const busy = "[BUSY] Wait for Pi to settle and inspect queued messages first.";
const unknown =
	"[UNKNOWN] Delivery is unconfirmed. Check the original response and tool effects. No retry granted.";
const instructions =
	"Use /ctx-check, correct the cause, then /ctx-continue. /ctx-cancel withdraws the task without undoing effects.";

export function activeRoute(ctx: ExtensionContext): Route | undefined {
	if (!ctx.model) return;
	const { provider, id: model, api, contextWindow, maxTokens, baseUrl } = ctx.model;
	return { provider, model, api, contextWindow, maxTokens, baseUrl };
}

function phase(branch: SessionEntry[]) {
	const tools: string[] = [];
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i];
		if (e.type === "custom_message" && (e.customType === resumeType || isRetryControl(e) || isFitControl(e))) continue;
		if (e.type !== "message" && e.type !== "custom_message") continue;
		if (e.type !== "message") break;
		if (e.message.role === "system") continue;
		// A failed attempt introduces no new tool step. Track the saved
		// results across a refused fit or another explicit continuation.
		if (e.message.role === "assistant" &&
			(e.message.stopReason === "aborted" || (e.message.stopReason === "error" && !e.message.content.length))) continue;
		if (e.message.role !== "toolResult") break;
		tools.push(e.message.toolName || "tool");
	}
	return { phase: tools.length ? ("continuation" as const) : ("input" as const), tools };
}

// Pi's custom entries are extension storage (e.g. a response footer).
// Even a hidden custom_message may change the task. Validate controls separately.
// Keep the entire original prefix, including metadata, in the receipt.
function metadata(e: SessionEntry) {
	return e.type === "custom" || e.type === "thinking_level_change" || e.type === "model_change" ||
		e.type === "label" || e.type === "session_info";
}

function suffix(branch: SessionEntry[], hold: PauseRecord) {
	const at = branch.findIndex((e) => e.id === hold.atHostEntryId);
	if (at < 0 || digest(branch.slice(0, at + 1)) !== hold.fingerprint) return;
	return branch.slice(at + 1).filter((e) => !metadata(e));
}

class RetryDuringPause extends Error {}

// A retry may start with a new Pi loadout. Compare the full original pause
// first; any other insertion, including a second control, still invalidates it.
function retryOnly(branch: SessionEntry[], hold: PauseRecord) {
	const tail = suffix(branch, hold);
	const last = tail?.at(-1);
	return tail && last?.type === "custom_message" && isRetryControl(last) &&
		tail.slice(0, -1).every(e => e.type === "message" && e.message.role === "system");
}

type Ticket = { id: string; nonce: string; cut: boolean; started: boolean; fit?: OutputFit };
type Rejected = {
	notice?: string;
	failedReply?: string;
	cutTarget?: number;
	fit?: OutputFit;
	code: string;
	before: string;
	length: number;
	route?: string;
	phase: "input" | "continuation";
};

/** A live local stop or a confirmed provider refusal can issue a receipt.
 * Neither historical messages nor a bare abort can mint a continuation. */
export function registerContinuations(
	pi: ExtensionAPI,
	runtime: DynamiteRuntime,
	view: (ctx: ExtensionContext) => HostView,
	report: (ctx: ExtensionContext, message: string, level?: NotifyLevel) => void,
	workers?: () => string,
	isWorker = () => false,
) {
	let rejected: Rejected | undefined;
	const notice = protocolNotice(runtime.agentDir);
	// This is evidence about one hook payload, not provider acceptance. Never
	// label a changed template or another Session with a previous check.
	let lastProtocol: { key: string; result: string } | undefined;
	function protocolStatus(ctx: ExtensionContext) {
		const route = activeRoute(ctx);
		if (!lastProtocol || !route) return "";
		const config = runtime.config(view(ctx));
		return config.enabled && lastProtocol.key === digest(bindProtocol(route, config.protocolTemplates))
			? "\nLast request: " + lastProtocol.result : "";
	}
	let attempt: ReturnType<typeof attemptFor>;
	let automatic: { id: string; fit: OutputFit } | undefined;
	let fit: OutputFit | undefined;
	let grant: string | undefined;
	let ticket: Ticket | undefined;
	let prior: string | undefined;
	const idle = (ctx: ExtensionContext) => !ticket && ctx.isIdle() && !ctx.hasPendingMessages();
	function pending(ctx: ExtensionContext, row = runtime.lastTransport(view(ctx))) {
		if (row?.type !== "pause" || row.phase === "withdrawn") return;
		// isLatestPause compares the journal object by identity. Only narrow its phase.
		if (ctx.sessionManager.getBranch().some((e) => e.id === row.atHostEntryId))
			return row as PauseRecord & { phase: "input" | "continuation" };
	}
	function transport(ctx: ExtensionContext, inspectOnly = false) {
		const row = runtime.lastTransport(view(ctx), inspectOnly);
		if (!row) return;
		if (row.type === "admission" && row.outcome !== "sent") return "unknown";
		const hold = pending(ctx, row);
		if (!hold) return;
		if (suffix(ctx.sessionManager.getBranch(), hold)?.length !== 0) return "changed";
		return hold;
	}
	function summary(ctx: ExtensionContext) {
		const hold = transport(ctx);
		if (hold === "unknown") return unknown;
		if (hold === "changed") return changed;
		if (!hold) return;
		if (ctx.mode === "tui") {
			const route = activeRoute(ctx);
			const branch = ctx.sessionManager.getBranch();
			const end = branch.findIndex((e) => e.id === hold.atHostEntryId);
			const tools = hold.phase === "continuation" ? phase(branch.slice(0, end)).tools : [];
			return pauseNotice(
				hold.code,
				hold.phase,
				route && routePolicy(runtime.config(view(ctx)), route, runtime.agentDir),
				undefined,
				tools,
			);
		}
		if (hold.code === "PROVIDER_LIMIT")
			return `[PENDING/${hold.phase}] Provider rejected the request. Switch via /model or review /ctx-takeover cut. ` + instructions;
		return (
			`[PENDING/${hold.phase}] [${hold.code}/${hold.phase}] Paused before sending. ` +
			(hold.code === "TAKEOVER" ? "Review /ctx-takeover cut or raise the target. " : "") +
			instructions
		);
	}
	const tokenizer = registerTokenizerUI(
		pi,
		runtime.agentDir,
		(ctx) => ({ route: activeRoute(ctx), config: runtime.config(view(ctx)) }),
		isWorker,
		(ctx) => {
			const hold = pending(ctx);
			return hold?.code === "ENCODER" && suffix(ctx.sessionManager.getBranch(), hold)?.length === 0;
		},
	);
	function check(ctx: ExtensionContext, explicit = false, offer = false, full = false) {
		const config = runtime.config(view(ctx));
		const route = activeRoute(ctx);
		const budget = explicit && config.enabled && route && runtime.outputReport(view(ctx));
		if (ctx.mode === "tui" && ctx.hasUI) {
			if (!explicit && !offer) return;
			if (explicit) tokenizer.clear(ctx);
			else if (offer) tokenizer.offer(ctx);
			if (config.enabled && route) {
				const p = routePolicy(config, route, runtime.agentDir);
				const text = routeDetails(route, p, ctx.ui.theme);
				if (explicit) {
					const task = summary(ctx);
					const details = task && !full ? [protocolLabel(route.api, config.protocolTemplates), "/ctx-check --full · Route and budget"] : [text, budget, workers?.()];
					report(ctx, [...details, task].filter(Boolean).join("\n") + protocolStatus(ctx));
				}
				else if (
					text !== prior &&
					(p.block || p.issue === "checksum mismatch" || p.issue === "encoder unavailable")
				)
					report(ctx, p.block?.message ?? "Local counts unavailable. Check /ctx-tokenizer.", "warning");
				prior = text;
				return;
			}
		}
		const text = !config.enabled
			? "[OFF] Dynamite disabled"
			: !route
				? "[MODEL] Select a model via /model"
				: describeRoute(config, route, runtime.agentDir);
		const status = explicit && config.enabled ? summary(ctx) : undefined;
		if (explicit || (text !== prior && config.enabled && !text.startsWith("[READY]") && ctx.hasUI))
			report(
				ctx,
				[text, status, budget, explicit && workers?.()].filter(Boolean).join("\n") + (explicit ? protocolStatus(ctx) : ""),
				explicit ? "info" : "warning",
			);
		prior = text;
	}
	localCommand(pi, "ctx-check", {
		description: "Inspect current route, accounting and pending request locally (no generation)",
		handler: async (args, ctx) => check(ctx, true, false, args === "--full"),
	});
	pi.on("session_start", (_, ctx) => {
		lastProtocol = undefined;
		check(ctx, false, true);
		if (runtime.config(view(ctx)).enabled) {
			const status = summary(ctx);
			if (status) {
				tokenizer.clear(ctx);
				report(ctx, status, "warning");
			}
		}
	});
	pi.on("model_select", (_, ctx) => check(ctx, false, true));
	pi.on("session_tree", () => {
		grant = ticket = rejected = automatic = fit = attempt = undefined;
		runtime.clearAuthorization();
	});
	function acceptsInput(ctx: ExtensionContext) {
		if (!runtime.config(view(ctx)).enabled || !pending(ctx)) return true;
		report(
			ctx,
			ctx.mode === "tui"
				? "New input not submitted.\n" + summary(ctx)
				: "[PENDING] New input not submitted. " + instructions,
			"warning",
		);
		return false;
	}
	pi.on("input", (_, ctx) => {
		if (!acceptsInput(ctx)) return { action: "handled" };
	});
	localCommand(pi, "ctx-takeover", {
		description: "Authorize one local cut on this branch (no generation): /ctx-takeover cut",
		handler: async (args, ctx) => {
			if (args.trim() !== "cut") {
				report(
					ctx,
					"For another manager use /new then /ctx-dig [topic]. /ctx-takeover cut permits one truncation of early history. Original entries remain searchable. No automatic retry.",
				);
				return;
			}
			if (!idle(ctx)) return report(ctx, busy, "warning");
			if (!runtime.config(view(ctx)).enabled) return report(ctx, "[OFF] Dynamite disabled", "warning");
			const hold = pending(ctx);
			if (hold) {
				if (suffix(ctx.sessionManager.getBranch(), hold)?.length !== 0) return report(ctx, changed, "warning");
				grant = hold.id;
				report(ctx, "History Cut authorized for this pending task only. Use /ctx-continue without retyping it.");
			} else {
				runtime.authorizeCut(view(ctx), true);
				report(ctx, "History Cut authorized for the next input on this branch.");
			}
		},
	});
	function task(args: string, ctx: ExtensionContext) {
		if (args.trim()) return void report(ctx, "Use the command without arguments.", "warning");
		if (!idle(ctx)) return void report(ctx, busy, "warning");
		const host = view(ctx);
		const config = runtime.config(host);
		if (!config.enabled) return void report(ctx, "[OFF] Dynamite disabled", "warning");
		const hold = pending(ctx);
		if (!hold)
			return void report(
				ctx,
				summary(ctx) ?? "[NO_PENDING] No confirmed pending request on this branch.",
				"warning",
			);

		return { host, config, hold };
	}

	localCommand(pi, "ctx-cancel", {
		description: "Withdraw the pending task; keep history and completed effects",
		handler: async (args, ctx) => {
			const current = task(args, ctx);
			if (!current) return;
			const { host, hold } = current;
			grant = undefined;
			runtime.clearAuthorization();
			pi.sendMessage(
				{ customType: "dynamite:withdraw", content: cancelText, details: hold.id, display: true },
				{ triggerTurn: false },
			);
			const marker = ctx.sessionManager.getLeafEntry();
			if (
				marker?.type !== "custom_message" ||
				marker.customType !== "dynamite:withdraw" ||
				marker.details !== hold.id ||
				marker.content !== cancelText
			)
				return report(ctx, changed, "error");
			runtime.recordPause(host, {
				...hold,
				id: randomUUID(),
				timestamp: new Date().toISOString(),
				atHostEntryId: marker.id,
				phase: "withdrawn",
			});
			return report(ctx, "[WITHDRAWN] Task withdrawn. Check completed effects separately.");
		},
	});

	localCommand(pi, "ctx-continue", {
		description: "Continue the blocked request once without resubmitting your task",
		handler: async (args, ctx) => {
			const current = task(args, ctx);
			if (!current) return;
			const { config, hold } = current;
			const route = activeRoute(ctx);
			if (!route) return report(ctx, "[MODEL] Select a model via /model", "warning");
			if (suffix(ctx.sessionManager.getBranch(), hold)?.length !== 0) return report(ctx, changed, "warning");
			// Do not append a new custom turn for a known missing prerequisite.
			// A changed model or a changed projection needs real conversion again.
			const policy = routePolicy(config, route, runtime.agentDir);
			if (policy.block)
				return report(ctx, `[${policy.block.code}/${hold.phase}] ${policy.block.message}`, "warning");
			if (
				hold.route === routeKey(route) &&
				runtime.isLatestPause(hold) &&
				((hold.code === "REASONING" && !policy.output) || (hold.code === "MEDIA" && !policy.images))
			) {
				return report(
					ctx,
					ctx.mode === "tui"
						? summary(ctx) ?? changed
						: `[${hold.code}/${hold.phase}] Still paused. ` + describeRoute(config, route, runtime.agentDir),
					"warning",
				);
			}
			ticket = { id: hold.id, nonce: randomUUID(), cut: grant === hold.id, started: false };
			grant = undefined;
			try {
				pi.sendMessage(
					{ customType: resumeType, content: resumeText, details: ticket.nonce, display: false },
					{ triggerTurn: true },
				);
			} catch (error) {
				ticket = undefined;
				throw error;
			}
		},
	});
	pi.on("before_agent_start", (e) => {
		if (!ticket) return;
		if (
			!ticket.started &&
			e.messageType === "custom" &&
			e.message.customType === resumeType &&
			e.message.details === ticket.nonce &&
			e.message.content === resumeText
		)
			ticket.started = true;
		else ticket = undefined;
	});
	pi.on("after_provider_response", e => { attempt?.statuses.push(e.status); });
	pi.on("message_end", ({ message }, ctx) => {
		if (message.role !== "assistant") return;
		const sent = attempt;
		attempt = undefined;
		const ok = message.stopReason !== "aborted" && message.stopReason !== "error";
		const refusal = sent && confirmedRefusal(sent, message);
		const input = ok ? billedPromptTokens(message.usage) : refusal?.input;
		const reported = input && Number.isSafeInteger(input) && input > 0 ? input : undefined;
		const receipt = runtime.requestFinished(ok, reported, refusal, message);
		if (!refusal || !receipt || ctx.signal?.aborted || receipt.atHostEntryId !== ctx.sessionManager.getLeafId()) return;
		const branch = ctx.sessionManager.getBranch();
		const stage = phase(branch);
		const ratio = refusal.input && refusal.window ? Math.min(1, refusal.window / refusal.input) : 1;
		rejected = {
			code: "PROVIDER_LIMIT", before: digest(branch), length: branch.length,
			phase: stage.phase, route: receipt.route, failedReply: digest(message), fit: refusal.fit,
			// Only used if the user explicitly authorizes a cut. Make that
			// operation useful even below the configured working target.
			cutTarget: receipt.tokens && Math.max(1, Math.floor(receipt.tokens * ratio * 0.9)),
		};
	});
	pi.on("agent_end", (_, ctx) => {
		const stop = rejected;
		rejected = ticket = undefined;
		runtime.clearAuthorization();
		if (!stop) return;
		const branch = ctx.sessionManager.getBranch();
		// Earlier agent_end handlers may already have appended local metadata.
		const additions = branch.slice(stop.length).filter((entry) => !metadata(entry));
		const [last] = additions;
		if (
			additions.length !== 1 ||
			last.type !== "message" ||
			last.message.role !== "assistant" ||
			(stop.failedReply ? digest(last.message) !== stop.failedReply : last.message.stopReason !== "aborted") ||
			digest(branch.slice(0, stop.length)) !== stop.before
		)
			return report(ctx, changed, "warning");
		const id = randomUUID();
		runtime.recordPause(view(ctx), {
			type: "pause",
			id,
			cutTarget: stop.cutTarget,
			timestamp: new Date().toISOString(),
			atHostEntryId: branch[branch.length - 1].id,
			phase: stop.phase,
			code: stop.code,
			route: stop.route,
			fingerprint: digest(branch),
		});
		if (stop.fit) automatic = { id, fit: stop.fit };
		else report(ctx, stop.notice ?? summary(ctx) ?? changed, "warning");
	});

	// Pi has finished its own retry/compaction decisions here. A queued
	// task, intervening branch change or another continuation takes priority.
	pi.on("agent_before_settle", (event, ctx) => {
		const next = automatic;
		automatic = undefined;
		if (!next) return;
		const hold = pending(ctx);
		if (!hold || hold.id !== next.id) return;
		if (!runtime.config(view(ctx)).enabled || event.outcome !== "error" || event.continue ||
			event.entries.length || event.context.pendingMessages.length || ctx.hasPendingMessages() ||
			ctx.signal?.aborted || suffix(ctx.sessionManager.getBranch(), hold)?.length !== 0) {
			report(ctx, summary(ctx) ?? changed, "warning");
			return;
		}
		ticket = { id: hold.id, nonce: randomUUID(), cut: false, started: true, fit: next.fit };
		return {
			entries: [{ type: "custom_message" as const, ...fitControl, details: ticket.nonce }],
			continue: true,
		};
	});
	pi.on("agent_settled", () => { automatic = ticket = fit = undefined; });

	return {
		acceptsInput,
		protocolStatus,
		attention(ctx: ExtensionContext) {
			const hold = transport(ctx, true);
			if (hold === "unknown") return "Delivery unknown · check effects first";
			if (hold === "changed") return "History changed · inspect before resuming";
			if (hold) return "Paused · " + hold.code + " · /ctx-check";
		},
		admit(ctx: ExtensionContext, payload: unknown, route: Route) {
			const retry = fit;
			fit = undefined;
			const host = view(ctx);
			const config = runtime.config(host);
			const overrides = config.protocolTemplates;
			const selected = bindProtocol(route, overrides);
			lastProtocol = undefined;
			let result;
			try {
				result = runtime.admit(host, payload, selected, retry, config);
			} catch (error) {
				if (error instanceof AdmissionError && error.code === "PROTOCOL")
					lastProtocol = { key: digest(selected), result: "mismatch · " + error.message };
				throw error;
			}
			if (selected.protocol) lastProtocol = { key: digest(selected), result: "template checked at Pi request hook" };
			attempt = attemptFor(selected, result, !!retry);
			const info = !isWorker() && notice(route.api, overrides);
			if (info) {
				try { report(ctx, info, "info"); } catch { /* Advisory only. */ }
			}
			if (retry) report(ctx, `Provider limit · retrying the same input with up to ${retry.value} output tokens.`);
			return result;
		},
		beforeProjection(ctx: ExtensionContext) {
			fit = undefined;
			check(ctx);
			const hold = pending(ctx);
			if (!hold && !ticket) return;
			const once = ticket;
			ticket = undefined;
			if (!hold) throw Error(changed);
			const branch = ctx.sessionManager.getBranch();
			if (!once && retryOnly(branch, hold))
				return new RetryDuringPause("Task still paused. Use /ctx-check and /ctx-continue instead of retrying.");
			if (!once?.started || once.id !== hold.id) throw Error(changed);
			const tail = suffix(branch, hold);
			const marker = tail?.at(-1);
			if (
				!tail ||
				marker?.type !== "custom_message" ||
				(once.fit ? !isFitControl(marker) : marker.customType !== resumeType || marker.content !== resumeText) ||
				marker.details !== once.nonce ||
				tail.slice(0, -1).some((e) => e.type !== "message" || e.message.role !== "system")
			)
				throw Error(changed);
			fit = once.fit;
			if (once.cut) runtime.authorizeCut(view(ctx), false, hold.cutTarget);
		},
		blocked(ctx: ExtensionContext, error: unknown) {
			const signal = ctx.signal;
			const live = signal && !signal.aborted;
			ctx.abort();
			const branch = ctx.sessionManager.getBranch();
			const stage = phase(branch);
			const code = error instanceof AdmissionError ? error.code : "GUARD";
			// Only a confirmed local refusal can carry the existing pause forward.
			// agent_end also checks that the sole new message is our aborted reply.
			if (live && signal.aborted && error instanceof RetryDuringPause) {
				const hold = pending(ctx);
				if (hold && retryOnly(branch, hold)) {
					rejected = {
						code: hold.code, phase: hold.phase, route: hold.route, cutTarget: hold.cutTarget, before: digest(branch),
						length: branch.length, notice: `[PENDING/${hold.phase}] ${error.message}`,
					};
					return;
				}
			}
			if (live && signal.aborted && error instanceof AdmissionError) {
				const route = activeRoute(ctx);
				rejected = { code, route: route && routeKey(route), before: digest(branch), length: branch.length, phase: stage.phase };
				if (ctx.mode === "tui") {
					const policy = route && routePolicy(runtime.config(view(ctx)), route, runtime.agentDir);
					rejected.notice = pauseNotice(code, stage.phase, policy, error.message, stage.tools, error.estimate);
					return;
				}
			}
			const effects = stage.tools.length
				? ` Tool results recorded: ${stage.tools.slice(0, 8).join(", ")}. Do not repeat calls.`
				: "";
			report(
				ctx,
				`[${code}/${stage.phase}] Dynamite blocked this request: ${error instanceof Error ? error.message : String(error)}${effects}`,
				"error",
			);
		},
	};
}
