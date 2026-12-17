/** The terminal and the short slash report share one view of the current projection. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Route } from "./admission.ts";
import { readConfig, writeConfig, type DynamiteConfig } from "./config.ts";
import {
	applyPanelChange, panelCategories, workingTargetRow, PANEL_ABSOLUTE_TOKENS, PANEL_PERCENTAGES,
	type PanelCategory, type PanelRow,
} from "./panel.ts";
import { workingTargetLabel, workingTargetTokens } from "./queue.ts";
import type { DynamiteStatus } from "./runtime.ts";
import type { PanelModel } from "./tui-panel.ts";

const n = (value: number) => value.toLocaleString("en-US");
const estimate = (value: number) => "~" + n(value);
const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
const custom = "Custom…";

function distance(delta: number) {
	return delta === 0 ? "at target" : n(Math.abs(delta)) + (delta > 0 ? " over target" : " below target");
}

function replacements({ blocks, pairs }: DynamiteStatus["changes"]) {
	return blocks + (blocks === 1 ? " summary" : " summaries") + " · " + pairs + (pairs === 1 ? " pair edit" : " pair edits");
}

export async function editTarget(
	ui: Pick<ExtensionContext["ui"], "select" | "input">,
	dir: string, config: DynamiteConfig, route: Route | undefined, current: () => Route | undefined, occupancy?: number,
) {
	const before = workingTargetLabel(config.threshold);
	const fixed = PANEL_ABSOLUTE_TOKENS.map(v => Number(v) / 1000 + "k · fixed");
	const relative = PANEL_PERCENTAGES.map(v => v + "% · of model window");
	const choices = [...fixed, custom, ...relative];
	const picked = await ui.select("Working target", ["Keep: " + before, ...choices]);
	if (!picked || !choices.includes(picked)) return;
	const value = picked === custom
		? (await ui.input("Fixed target in tokens (e.g. 225000 or 225k)"))?.trim()
		: picked.split(" ")[0];
	if (!value) return;
	if (picked === custom && !/^\d+k?$/i.test(value)) throw Error("Enter tokens such as 225k or 225000.");
	const next = applyPanelChange(config, "workingTarget", value);
	const label = workingTargetLabel(next.threshold);
	if (label === before) return;
	const effective = workingTargetTokens(next.threshold, route?.contextWindow);
	const preview = [
		"Working target · this Pi profile",
		before + " → " + label,
		next.threshold.mode === "tokens" ? "Fixed across models." :
			effective === undefined ? "Scales with each model window." : "Current window: " + n(effective) + " tokens.",
		...(effective !== undefined && occupancy !== undefined
			? ["At " + estimate(occupancy) + ": " + distance(occupancy - effective) + "."] : []),
		...(route?.contextWindow && effective !== undefined && effective >= route.contextWindow
			? ["Target reaches or exceeds this model window."] : []),
		"Sending limits stay unchanged.",
	].join("\n");
	if (await ui.select(preview, ["Cancel", "Save target"]) !== "Save target") return;
	const latest = readConfig(dir);
	const identity = (r?: Route) => r && [r.provider, r.model, r.api, r.contextWindow, r.baseUrl];
	if (JSON.stringify(identity(route)) !== JSON.stringify(identity(current())) || latest.warnings.length ||
		JSON.stringify(config) !== JSON.stringify(latest.config))
		throw Error("Model or settings changed or invalid. Reopen the target selector.");
	writeConfig(dir, next);
	return label;
}

export function sessionView(status: DynamiteStatus, config: DynamiteConfig) {
	const { occupancy: usage, queue, blocks, changes } = status;
	const goal = workingTargetTokens(config.threshold, usage?.contextWindow);
	const delta = usage && goal !== undefined ? usage.tokens - goal : undefined;
	const relation = delta === undefined ? "target unknown" : distance(delta);
	const headline = !config.enabled ? "Disabled · requests pass through" : !usage ? "No usage yet" :
		estimate(usage.tokens) + " tokens · " + relation;
	const target = workingTargetLabel(config.threshold) +
		(config.threshold.mode === "percentage" && goal !== undefined ? " · " + n(goal) : "");
	const protectedCount = queue.waiting.protected ?? 0;
	const other = queue.count - queue.ready - protectedCount;
	const pending = [queue.ready + " ready", protectedCount && protectedCount + " protected", other && other + " other"]
		.filter(Boolean).join(" · ");
	const more = changes.blocks || changes.pairs ? replacements(changes) : undefined;
	const window = usage?.contextWindow && usage.percent !== undefined
		? n(usage.contextWindow) + " · " + Math.round(usage.percent) + "%" : "Unknown";
	const preview = changes.preview === undefined ? undefined : estimate(changes.preview) + " tokens";
	const difference = usage && changes.preview !== undefined ? usage.tokens - changes.preview : undefined;
	const net = difference === undefined ? undefined : difference < 0 ? estimate(-difference) + " more" : estimate(difference) + " fewer";
	const summaries = blocks.count + (blocks.count === 1 ? " block" : " blocks");
	const background = status.compression === "idle" && !config.autoCompress ? "Auto off" : status.compression;
	return { headline, target, pending, more, preview, net, window, summaries, background, over: delta !== undefined && delta > 0,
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

function changesPage(status: DynamiteStatus, net?: string): PanelCategory {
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
	if (changes.last) rows.push(info("trigger", "Last application", changes.last, "Recorded reason on this branch."));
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
		info("signed", "Signed reasoning", estimate(m.components.reasoning), "Counted from matched steps. Unverified summaries stay in other materials."),
		info("results", "Tool results", estimate(m.components.results), "Includes visible results, labels, images and omission markers."),
		info("other", "Other materials", estimate(m.components.other), "Remaining messages, summaries and framing."),
		info("fixed", "System & tools", estimate(m.fixed), "Separate overhead before calibration. The headline includes automatic calibration."),
		info("protected", "Protected subset", estimate(m.protectedReasoning), "Signed reasoning inside the protected tail. Earlier edits can still affect GPT replay."),
		info("applied", "Reasoning edits", String(status.changes.appliedReasoning), "Applied reasoning-only marks on this branch. Route changes can suspend replay."),
		info("foreign", "Excluded steps", String(m.foreignSteps), "Other routes' reasoning excluded here. The original Session retains it."),
		info("blocks", "Summaries", blocks.count + " · through step " + blocks.throughStep, "Summary blocks in the active projection."),
		info("calibration", "Calibration", occupancy?.state ?? "No sample", "Automatic per-route meter. See /ctx-info --full for detailed evidence."),
	];
	if (m.reported !== undefined) rows.push(info("sample", "Last input", n(m.reported) +
		(m.accepted === undefined ? " · excluded" : " → " + n(m.accepted)), "Raw provider input → value used for calibration. Historical sample."));
	if (occupancy?.radius !== undefined) rows.push(info("error", "Recent error", "±" + n(occupancy.radius), "Recent errors do not guarantee a bound on the next request."));
	if (m.removed) rows.push(info("removed", "Last GPT report", m.removed.items + " removed · " + m.removed.partial + " partial steps",
		m.removed.tail + " removed items in the protected tail. Only this report applies."));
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
	rows.push({ ...workingTargetRow(config), currentValue: v.target });
	if (config.enabled) {
		rows.push(link("changes", "Reduce queue", v.pending, v.protectedOnly
			? "No action needed. Waiting for material to leave the protected tail."
			: "Inspect waiting reasons, preview the batch or apply ready changes."));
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
	if (config.enabled) categories.push(contextPage(status), changesPage(status, v.net));
	if (route) categories.push(route);
	categories.push(...settings);
	const name = (id: string) => route?.rows.find(r => r.id === id)?.currentValue;
	let focus = "workingTarget";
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
