/** The terminal and the short slash report share one view of the current projection. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Route } from "./admission.ts";
import { readConfig, writeConfig, type DynamiteConfig } from "./config.ts";
import {
	applyPanelChange, panelCategories, workingTargetRow, cleanupGoalRow, PANEL_ABSOLUTE_TOKENS, PANEL_PERCENTAGES,
	type PanelCategory, type PanelRow,
} from "./panel.ts";
import { budgetAdvice, budgetLabel } from "./output-budget.ts";
import { cleanupReview, type CleanupRange } from "./vendor/application-policy.js";
import { policyRange, workingTargetLabel, workingTargetTokens } from "./queue.ts";
import type { DynamiteStatus } from "./runtime.ts";
import type { PanelModel } from "./tui-panel.ts";

const n = (value: number) => value.toLocaleString("en-US");
const estimate = (value: number) => "~" + n(value);
const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
const custom = "Custom…";

function distance(delta: number) {
	return delta === 0 ? "at trigger" : n(Math.abs(delta)) + (delta > 0 ? " over trigger" : " below trigger");
}

function replacements({ blocks, pairs, writes = [] }: DynamiteStatus["changes"]) {
	const notes = writes.filter(w => w.ready).length;
	return blocks + (blocks === 1 ? " summary" : " summaries") + " · " + pairs + (pairs === 1 ? " pair edit" : " pair edits") +
		(notes ? " · " + notes + (notes === 1 ? " Write" : " Writes") : "");
}

function goalLabel(config: DynamiteConfig, range?: CleanupRange) {
	const mode = config.cleanupGoalPercent ? config.cleanupGoalPercent + "%" : "Auto";
	return range ? mode + " · " + estimate(range.goal) : mode + " · unknown";
}

async function pickGoal(ui: Pick<ExtensionContext["ui"], "select" | "input">, config: DynamiteConfig, window?: number) {
	const options = [undefined, 50, 60, 70, 80].map(cleanupGoalPercent => {
		const next = { ...config, cleanupGoalPercent };
		return { next, label: goalLabel(next, policyRange(next, window)).replace("~", "") };
	});
	const selected = await ui.select("After cleanup", [...options.map(p => p.label), custom]);
	if (selected !== custom) return options.find(p => p.label === selected)?.next;
	const input = (await ui.input("Keep % of cleanup trigger (1–99)"))?.trim();
	if (!input) return;
	if (!/^[1-9]\d?%?$/.test(input)) throw Error("Enter a whole percentage from 1 to 99.");
	return { ...config, cleanupGoalPercent: parseInt(input, 10) };
}

async function pickTrigger(ui: Pick<ExtensionContext["ui"], "select" | "input">, config: DynamiteConfig) {
	const before = workingTargetLabel(config.threshold);
	const fixed = PANEL_ABSOLUTE_TOKENS.map(v => Number(v) / 1000 + "k · fixed");
	const relative = PANEL_PERCENTAGES.map(v => v + "% · of model window");
	const choices = [...fixed, custom, ...relative];
	const picked = await ui.select("Cleanup trigger", ["Keep: " + before, ...choices]);
	if (!picked || !choices.includes(picked)) return;
	const value = picked === custom
		? (await ui.input("Fixed target in tokens (e.g. 225000 or 225k)"))?.trim()
		: picked.split(" ")[0];
	if (!value) return;
	if (picked === custom && !/^\d+k?$/i.test(value)) throw Error("Enter tokens such as 225k or 225000.");
	return applyPanelChange(config, "workingTarget", value);
}

export async function editTarget(
	ui: Pick<ExtensionContext["ui"], "select" | "input">,
	dir: string, config: DynamiteConfig, route: Route | undefined, current: () => Route | undefined, occupancy?: number,
	field = "workingTarget",
) {
	const window = route?.contextWindow;
	let next = config;
	while (true) {
		const draft = field === "cleanupGoal" ? await pickGoal(ui, next, window) : await pickTrigger(ui, next);
		if (!draft) return;
		next = draft;
		const effective = workingTargetTokens(next.threshold, window);
		const range = policyRange(next, window);
		const label = workingTargetLabel(next.threshold);
		const goal = goalLabel(next, range);
		const preview = [
			"Cleanup policy · this Pi profile",
			"Trigger: " + label + (next.threshold.mode === "percentage" && effective ? " · " + n(effective) : ""),
			"After cleanup: " + goal,
			...(range ? ["Room for new work: " + n(range.headroom)] : []),
			...(effective !== undefined && occupancy !== undefined
				? ["At " + estimate(occupancy) + ": " + distance(occupancy - effective) + "."] : []),
			...(window && effective !== undefined && effective >= window ? ["Trigger reaches or exceeds this model window."] : []),
			"Sending limits stay unchanged.",
		].join("\n");
		const action = await ui.select(preview, ["Cancel", "Save policy", "Change trigger…", "Change goal…"]);
		if (action === "Change trigger…" || action === "Change goal…") {
			field = action === "Change goal…" ? "cleanupGoal" : "workingTarget";
			continue;
		}
		if (action !== "Save policy" ||
			(label === workingTargetLabel(config.threshold) && next.cleanupGoalPercent === config.cleanupGoalPercent)) return;
		const latest = readConfig(dir);
		const identity = (r?: Route) => r && [r.provider, r.model, r.api, r.contextWindow, r.baseUrl];
		if (JSON.stringify(identity(route)) !== JSON.stringify(identity(current())) || latest.warnings.length ||
			JSON.stringify(config) !== JSON.stringify(latest.config))
			throw Error("Model or settings changed or invalid. Reopen the cleanup policy.");
		writeConfig(dir, next);
		return label + " → " + goal;
	}
}

export function sessionView(status: DynamiteStatus, config: DynamiteConfig) {
	const { occupancy: usage, queue, blocks, changes } = status;
	const trigger = workingTargetTokens(config.threshold, usage?.contextWindow);
	const range = policyRange(config, usage?.contextWindow);
	const goal = goalLabel(config, range);
	const delta = usage && trigger !== undefined ? usage.tokens - trigger : undefined;
	const relation = delta === undefined ? "trigger unknown" : distance(delta);
	const headline = !config.enabled ? "Disabled · requests pass through" : !usage ? "No usage yet" :
		estimate(usage.tokens) + " tokens · " + relation;
	const target = workingTargetLabel(config.threshold) +
		(config.threshold.mode === "percentage" && trigger !== undefined ? " · " + n(trigger) : "");
	const protectedCount = queue.waiting.protected ?? 0;
	const other = queue.count - queue.ready - protectedCount;
	const pending = [queue.ready + " ready", protectedCount && protectedCount + " protected", other && other + " other"]
		.filter(Boolean).join(" · ");
	const more = changes.blocks || changes.pairs || changes.writes?.some(w => w.ready) ? replacements(changes) : undefined;
	const window = usage?.contextWindow && usage.percent !== undefined
		? n(usage.contextWindow) + " · " + Math.round(usage.percent) + "%" : "Unknown";
	const preview = changes.preview === undefined ? undefined : estimate(changes.preview) + " tokens";
	const difference = usage && changes.preview !== undefined ? usage.tokens - changes.preview : undefined;
	const net = difference === undefined ? undefined : difference < 0 ? estimate(-difference) + " more" : estimate(difference) + " fewer";
	const summaries = blocks.count + (blocks.count === 1 ? " block" : " blocks");
	const background = status.compression === "idle" && !config.autoCompress ? "Auto off" : status.compression;
	const review = cleanupReview(range, usage?.tokens, difference ?? 0);
	return { headline, target, goal, review, pending, more, preview, net, window, summaries, background, over: delta !== undefined && delta > 0,
		protectedOnly: !more && protectedCount > 0 && protectedCount === queue.count };
}

function info(id: string, label: string, currentValue: string, description: string): PanelRow {
	return { id, label, currentValue: clean(currentValue), description, kind: "readonly" };
}

function link(page: string, label: string, value: string, description: string): PanelRow {
	return { ...info("go-" + page, label, value, description), kind: "link", page };
}

function action(id: string, label: string, description: string): PanelRow {
	return { id, label, description, kind: "action", currentValue: "" };
}

export function changeSummary(status: DynamiteStatus) {
	const { queue, changes } = status;
	return queue.ready + (queue.ready === 1 ? " reduction · " : " reductions · ") + replacements(changes);
}

function changesPage(status: DynamiteStatus, { net, review }: ReturnType<typeof sessionView>): PanelCategory {
	const { queue, changes, lastRun, lastFailure } = status;
	const waiting = {
		protected: "Inside the protected tail. Both step and token protection must expire.",
		boundary: "At a history boundary; excluded from this batch.",
		covered: "Already covered by an applied summary.",
		gone: "Outside the current projection.",
		"not-ready": "Unavailable in this projection. Check replay and summary eligibility.",
	};
	const rows = [
		info("ready", "Ready now", queue.ready + " of " + queue.count + (queue.count === 1 ? " reduction" : " reductions"),
			queue.ready ? "Eligible for application. Scheduling may still wait." : "No reduction ready. See below for other edits and waiting reasons."),
		info("weight", "Ready weight", estimate(queue.tokens) + " tokens", "Reduction weights only. Net change depends on the entire projection."),
		info("replacements", "Also ready", replacements(changes), "Included when applying all ready changes."),
	];
	if (review && review.phase !== "normal") {
		const amount = Math.max(review.current, review.trigger) - review.goal;
		const done = Math.min(100, Math.floor(Math.max(0, review.ready) * 100 / amount));
		rows.unshift(
			info("plan", "Preparing cleanup", n(review.trigger) + " → " + estimate(review.goal),
				"At the trigger or current size if higher. Keep anything needed for the task."),
			info("progress", "Net ready", done + "% · " + estimate(review.ready) + " / " + estimate(amount),
				"Net change across the whole ready batch. A negative amount adds material."),
			info("gap", "Still to review", estimate(review.remaining) + " tokens",
				"Additional savings to seek. Only queue spent material. This goal never forces removal."),
		);
	}
	for (const phase of status.phases ?? []) {
		rows.push(info("phase-" + phase.tags, phase.summaries > 1 ? "Review merge" : "Review phase",
			phase.tags + " · " + estimate(phase.tokens),
			"Material before a new summary. Overlaps individual reviews. Use ctx_compress only for finished work; keep decisions, open issues and evidence."));
	}
	for (const [index, w] of (changes.writes ?? []).entries()) {
		rows.push({ ...action(w.id, "Pending Write " + (index + 1) + "…",
			"Review the full Agent note locally or withdraw this revision. Applies with the next ready cleanup."),
			currentValue: "v" + w.revision + " · " + estimate(w.tokens) + (w.ready ? " ready" : " waiting") });
	}
	if (changes.readyReasoning) rows.push(info("reasoning", "Of reductions", changes.readyReasoning + " reasoning only",
		"These edits keep native calls and results. Other reductions can also affect reasoning."));
	if (changes.protectedPairs) rows.push(info("protectedPairs", "Waiting pairs", changes.protectedPairs + " protected",
		"At least one member of the edited group is protected."));
	for (const [reason, count] of Object.entries(queue.waiting)) {
		rows.push(info("wait-" + reason, "Waiting", count + " " + reason, waiting[reason as keyof typeof waiting]));
	}
	if (changes.preview !== undefined) {
		rows.push(info("preview", "After applying", estimate(changes.preview) + " tokens", "Local estimate immediately after applying. Next-request labels and provider usage can differ."));
		if (net) rows.push(info("net", "Estimated change", net, "Compared with current occupancy. Includes replacements and markers."));
		if (changes.exposed) rows.push(info("risk", "Prefix risk", estimate(changes.exposed) + (changes.hold ? " · batching" : " · no hold"),
			"Earlier edits can invalidate protected GPT reasoning. Automatic batching may wait up to three replies. Applying now bypasses the hold."));
		rows.push(action("triggerNow", "Apply ready changes…", "Review the full batch before applying. No model call."));
	}
	rows.push(action("reduceMessages", "Queue reduction…", "Mark messages, summaries or signed reasoning by tag."));
	if (status.remaining) {
		const { parts, adjustment } = status.remaining;
		const labels = { protected: "Protected tail", users: "User messages", summaries: "Summaries", notes: "Agent notes",
			records: "History markers", retained: "Marked steps", work: "Other work", other: "Other history" };
		rows.push(info("remaining", "Remaining", estimate(status.remaining.tokens),
			changes.preview === undefined ? "No batch ready; same as current occupancy."
				: "After all ready edits. The subtotals below include each surviving message once."));
		for (const key of Object.keys(labels) as (keyof typeof parts)[]) {
			if (parts[key]) rows.push(info("remaining-" + key, labels[key], estimate(parts[key]),
				key === "retained" ? "Reduced steps still carrying native arguments or reasoning after the batch."
					: "After all ready edits. Protected messages are counted only in Protected tail. Local estimate before calibration."));
		}
		rows.push(info("remaining-fixed", "System & tools", estimate(status.meter.fixed), "Fixed overhead. See Context for tool declaration cost."));
		if (adjustment) rows.push(info("remaining-adjustment", "Calibration", n(adjustment), "Correction applied once to the local estimate."));
	}
	if (changes.last) rows.push(info("trigger", "Last application", changes.last, "Recorded reason on this branch."));
	const landing = changes.landing;
	if (landing) rows.push(info("landing", "Last projection", estimate(landing.before) + " → " + estimate(landing.projected),
		"Then: trigger " + n(landing.trigger) + ", goal " + n(landing.goal) + ". Local estimate before the next request."));
	if (lastRun) rows.push(info("lastRun", "Last compression", lastRun.outcome + " · steps " + lastRun.stepRange,
		n(lastRun.input) + " in / " + n(lastRun.output) + " out · background model usage"));
	if (lastFailure) rows.push(info("lastFailure", "Last failure", "/ctx-info --full", "Inspect the detailed compression report."));
	return { id: "changes", label: "Changes", rows };
}

function contextPage(status: DynamiteStatus): PanelCategory {
	const { meter: m, occupancy, blocks } = status;
	const rows = [
		info("material", "Local materials", estimate(m.material), "Projected messages, including counted reasoning. Before calibration."),
		info("args", "Tool arguments", estimate(m.components.arguments), "Estimated argument bodies, bounded by each step's remaining weight after signed reasoning."),
		info("signed", "Reasoning in use", estimate(m.components.reasoning), "Counted from matched steps. Unverified summaries stay in other materials."),
		info("results", "Tool results", estimate(m.components.results), "Includes visible results, labels, images and omission markers."),
		info("other", "Other materials", estimate(m.components.other), "Remaining messages, summaries and framing."),
		info("fixed", "System & tools", estimate(m.fixed), "Separate overhead before calibration. The headline includes automatic calibration."),
		info("protected", "Protected subset", estimate(m.protectedReasoning), "Signed reasoning inside the protected tail. Earlier edits can still affect GPT replay."),
		info("applied", "Reasoning edits", String(status.changes.appliedReasoning), "Applied reasoning-only marks on this branch. Route changes can suspend replay."),
		info("foreign", "Excluded steps", String(m.foreignSteps), "Other routes' reasoning excluded here. The original Session retains it."),
		info("blocks", "Summaries", blocks.count + " · through step " + blocks.throughStep, "Summary blocks in the active projection."),
		info("calibration", "Calibration", occupancy?.state ?? "No sample", "Automatic per-route meter. See /ctx-info --full for detailed evidence."),
	];
	const b = status.output;
	if (b) {
		if (b.trend.length > 1)
			rows.push(info("trend", "Recent limits", b.trend.map(n).join(" → "), "Last explicit output limits on this route, oldest first."));
		if (b.cleanup) rows.push(info("usage-refresh", "Usage after cleanup", b.cleanup,
			"Confirmed: matched, accepted raw sample. Reported: raw reading only. Waiting: no fresh Usage yet."));
		if (b.implied !== undefined) rows.push(info("implied", "If window-limited",
			(b.floor ? "≥ " : "~") + n(b.implied), "Input implied by Pi 1.10 on Responses. Explicit caps can give the same limit. Check /ctx-check."));
	}
	if (m.toolTokens !== undefined) rows.splice(6, 0,
		info("declarations", "Tool declarations", estimate(m.toolTokens), m.toolBasis === "wire"
			? "Within System & tools. Last matching request, including later tool loads."
			: "Within System & tools. Local Pi loadout estimate, before provider conversion."),
		info("system", "System & other", estimate(m.fixed - m.toolTokens), "Remaining fixed overhead including system instructions and response options."));
	if (m.reported !== undefined) rows.push(info("sample", "Last input", n(m.reported) +
		(m.accepted === undefined ? " · excluded" : " → " + n(m.accepted)), "Raw provider input → value used for calibration. Historical sample."));
	if (occupancy?.radius !== undefined) rows.push(info("error", "Recent error", "±" + n(occupancy.radius), "Recent errors do not guarantee a bound on the next request."));
	if (m.removed) rows.push(info("removed", "Last GPT report", m.removed.items + " removed · " + m.removed.partial + " partial steps",
		m.removed.tail + " removed items in the protected tail." + (m.removed.bound === undefined
			? " Only this report applies."
			: " " + m.removed.bound + " matched in prepared input. Retention of other items is unconfirmed, even on a cache hit.")));
	if (m.lastReview) rows.push(info("review", "Last prefix review", m.lastReview.held ? "Batched" : "Eligible",
		"Then at risk: " + estimate(m.lastReview.exposed) + " reasoning tokens. Past review, not a current hold."));
	if (m.possibleReasoningDrop) rows.push(info("drop", "Possible drop", estimate(m.possibleReasoningDrop), "Prior-turn reasoning may be missing. Sample excluded."));
	// Surface the largest three steps alongside the breakdown. Keep the
	// rest below the diagnostics so a long history cannot bury the meter.
	const items = status.materials.map(item => ({
		...action("material-" + item.tag, "#" + item.tag + " " + item.tools,
			"Arguments " + estimate(item.arguments) + " · signed reasoning " + estimate(item.reasoning) +
			". Results: " + item.omitted + " omitted, " + item.queued + " queued, " +
			(item.remaining.length - 1) + " open." + (item.commentary ? " Includes assistant text." : "") +
			" Enter to read originals or queue."),
		currentValue: estimate(item.arguments + item.reasoning) + " · review",
	}));
	rows.splice(5, 0, ...items.slice(0, 3));
	rows.push(...items.slice(3));
	return { id: "context", label: "Context", rows };
}

export function workbenchPanel(
	config: DynamiteConfig, status: DynamiteStatus, route?: PanelCategory, attention?: string,
): PanelModel {
	const v = sessionView(status, config);
	const { changes, occupancy } = status;
	const settings = panelCategories(config);
	settings[0].rows.push(action("resetDefaults", "Reset to defaults…", "Reset the profile, including all route overrides."));
	const rows: PanelRow[] = [];
	const alert = config.enabled && (attention ?? route?.rows.find(row => row.id === "routeError")?.currentValue);
	if (alert) rows.push(info("attention", "Request", alert, "Run /ctx-check to inspect delivery, pending tasks and route conditions."));
	const policy = [{ ...workingTargetRow(config), currentValue: v.target }, { ...cleanupGoalRow(config), currentValue: v.goal }];
	settings[0].rows.splice(0, 2, ...policy);
	rows.push(...policy);
	if (config.enabled) {
		if (status.output) rows.push(info("output", "Last output limit", budgetLabel(status.output), budgetAdvice(status.output)));
		rows.push(link("changes", "Reduce queue", v.pending, v.protectedOnly
			? "No action needed. Waiting for material to leave the protected tail."
			: "Inspect waiting reasons, preview the batch or apply ready changes."));
		rows.push(action("history", "Working history…", "Read recent user instructions, tool receipts, summaries and Agent notes locally. Verify live status separately."));
		if (changes.writes?.length) rows.push({
			...link("changes", "Pending Writes", String(changes.writes.length), "Review the drafts in Changes."),
			id: "pendingWrites", field: changes.writes[0].id,
		});
		if (v.more) rows.push(info("more", "Also ready", v.more, "These changes apply with ready reductions."));
		if (v.preview) rows.push(info("preview", "After applying", v.preview, "All ready changes · still pending. See Changes for the batch."));
		if (changes.exposed) rows.push(info("risk", changes.hold ? "Batching" : "Prefix risk", estimate(changes.exposed) + " reasoning at risk", "Early edits may affect protected GPT reasoning."));
		if (v.net) rows.push(info("net", "Estimated change", v.net, "Compared with current occupancy. Inspect Changes for individual queue weights."));
		rows.push(link("context", "Calibration", occupancy?.state ?? "No sample", "Inspect the context breakdown and last provider report."));
		rows.push(info("window", "Model window", v.window, "Catalog window for reference. Actual sending limits are separate."));
		if (route) rows.push(link("route", "Model & Route", status.meter.text, "Inspect tokenizer, image estimates, replay and send reserves."));
		rows.push({ ...link("settings", "Compression", v.background, "Background summaries can make extra model calls."), field: "autoCompress" });
	} else {
		rows.push({ ...link("settings", "Settings", "Enable Dynamite", "Manage projection and background work."), field: "enabled" });
	}
	const categories: PanelCategory[] = [{ id: "session", label: "Session", rows }];
	if (config.enabled) categories.push(contextPage(status), changesPage(status, v));
	if (route) categories.push(route);
	categories.push(...settings);
	const name = (id: string) => route?.rows.find(r => r.id === id)?.currentValue;
	let focus = "go-changes";
	if (alert) focus = "attention";
	else if (!config.enabled) focus = "go-settings";
	else if (v.over) focus = changes.key || v.protectedOnly ? "go-changes" : "go-context";
	return {
		title: "Dynamite  ·  " + (route ? name("routeProvider") + " / " + name("routeModel") : "Choose a model with /model"),
		subtitle: v.headline,
		categories,
		initialState: {
			categoryId: "session", focusedPane: "fields", narrowScreen: "fields",
			fieldId: focus,
		},
	};
}
