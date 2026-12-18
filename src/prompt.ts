import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DynamiteConfig } from "./config.ts";
import type { DynamiteStatus } from "./runtime.ts";
import { budgetLabel } from "./output-budget.ts";
import { sessionView } from "./workbench.ts";

export type Palette = Pick<ExtensionContext["ui"]["theme"], "fg">;

// Pi wraps notifications in the current theme's dim foreground. Reset the
// foreground for values, and keep the label column narrow enough for a split pane.
export function card(theme: Palette | undefined, title: string, rows: [string, string][], footer?: string) {
	const paint = (color: "accent" | "muted" | "text", value: string) => theme?.fg(color, value) ?? value;
	return [
		paint("accent", title),
		...rows.map(([label, value]) => paint("muted", label.padEnd(13)) + paint("text", value)),
		...(footer ? [paint("muted", footer)] : []),
	].join("\n");
}

export function contextSummary(
	status: DynamiteStatus,
	config: DynamiteConfig,
	theme?: Palette,
	attention?: string,
) {
	const v = sessionView(status, config);
	const rows: [string, string][] = [];
	if (attention) rows.push(["Request", attention]);
	rows.push(["Trigger", v.target], ["Goal", v.goal]);
	if (config.enabled) {
		if (status.output) rows.push(["Last limit", budgetLabel(status.output)]);
		rows.push(["Reduce", v.pending]);
		if (v.more) rows.push(["Also ready", v.more]);
		if (v.preview) rows.push(["If applied", v.preview]);
		if (status.changes.exposed) rows.push([status.changes.hold ? "Batching" : "Prefix risk", "~" + status.changes.exposed.toLocaleString("en-US") + " reasoning"]);
		if (v.net) rows.push(["Est. change", v.net]);
		else if (status.queue.ready) rows.push(["Ready weight", "~" + status.queue.tokens.toLocaleString("en-US") + " tokens"]);
		rows.push(["Window", v.window], ["Calibration", status.occupancy?.state ?? "No sample"],
			["Summaries", v.summaries], ["Compression", v.background], ["Tokenizer", status.meter.text]);
		if (status.lastRun) rows.push(["Last run", status.lastRun.outcome]);
		if (status.lastFailure) rows.push(["Last failure", "See /ctx-info --full"]);
	}
	return card(theme, v.headline, rows, "/dynamite  ·  /ctx-info --full  ·  /ctx-check");
}
