import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DynamiteConfig } from "./config.ts";
import type { DynamiteStatus } from "./runtime.ts";
import { statusRows } from "./panel.ts";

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
	counter?: string,
) {
	const settings = config.threshold;
	const target =
		settings.mode === "percentage"
			? settings.percentage + "% of window"
			: settings.tokens.toLocaleString("en-US") + " tokens";
	const values = Object.fromEntries(statusRows(status).map((row) => [row.id, row.currentValue]));
	const rows: [string, string][] = [
		["Occupancy", values.occupancy],
		...(status.occupancy?.state ? [["Calibration", status.occupancy.state] as [string, string]] : []),
		["Target", target],
		["Reduce", values.queue],
		["Summaries", values.blocks],
		["Compression", status.compression === "idle" && !config.autoCompress ? "Auto off" : status.compression],
	];
	if (counter && config.enabled) rows.push(["Tokenizer", counter]);
	if (status.lastRun) rows.push(["Last run", values.lastRun]);
	if (status.lastFailure) rows.push(["Last failure", "See /ctx-info --full"]);
	return card(
		theme,
		"Dynamite  ·  " + (config.enabled ? "Session" : "Disabled"),
		rows,
		"/ctx-info --full  ·  /ctx-check for this model",
	);
}
