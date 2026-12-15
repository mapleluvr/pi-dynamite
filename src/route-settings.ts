import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_IMAGE_RESERVE, routePolicy, type Route } from "./admission.ts";
import { readConfig, writeConfig, type DynamiteConfig, type TokenProfile } from "./config.ts";
import { routeKey } from "./feedback.ts";
import type { PanelCategory, PanelRow } from "./panel.ts";

const allow = "Use output reserve";
const pause = "Pause on signed reasoning";
const pauseImages = "Pause on inline images";
const reset = "Default";
const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");

export function routeCategory(config: DynamiteConfig, route: Route, agentDir?: string): PanelCategory {
	const p = routePolicy(config, route, agentDir);
	const scope = clean(`${route.provider} / ${route.model} · ${route.api}`);
	const readonly = (id: string, label: string, value: string): PanelRow => ({
		id,
		label,
		description: scope,
		currentValue: clean(value),
		kind: "readonly",
	});
	const rows: PanelRow[] = [];
	if (p.block) rows.push(readonly("routeError", "Check /ctx-check", p.block.code));
	else {
		const signed = p.output !== undefined;
		const value = p.profile?.trustReasoningOutput;
		const image = p.profile?.imageReserveTokens;
		rows.push(
			{
				id: "trustReasoningOutput",
				label: "Signed reasoning",
				kind: signed ? "choice" : "readonly",
				description: signed ? "Use reported usage once per matching signed reply." : "Chat uses no signed reserve.",
				currentValue: !signed
					? "n/a"
					: (p.output ? "Reserve" : "Pause") + (value === undefined ? " (default)" : ""),
				values: [allow, pause, reset],
			},
			{
				id: "imageReserveTokens",
				label: "Image reserve",
				kind: "choice",
				description: "Local planning tokens per inline image.",
				currentValue: (p.images ? String(p.images) : "Pause") + (image === undefined ? " (default)" : ""),
				values: [...new Set([
					String(DEFAULT_IMAGE_RESERVE), "4096", "16384",
					...(typeof image === "number" ? [String(image)] : []), pauseImages, reset,
				])],
			},
		);
	}
	rows.push(
		readonly("routeProvider", "Provider", route.provider),
		readonly("routeModel", "Model", route.model),
		readonly("routeApi", "API", route.api),
		readonly("routeDelta", "Usage Delta", p.billing ? "On" : "Off"),
	);
	return { id: "route", label: "Model metering", rows };
}

export function changeRouteSetting(
	config: DynamiteConfig,
	route: Route,
	field: string,
	value: string,
	agentDir?: string,
): DynamiteConfig {
	const row = routeCategory(config, route, agentDir).rows.find((r) => r.id === field);
	if (row?.kind !== "choice" || !row.values?.includes(value) || config.profileErrors?.length)
		throw Error("Cannot edit this route. Inspect /ctx-check and dynamite/config.json.");
	const profiles = [...(config.tokenProfiles ?? [])];
	const { provider, model, api } = route;
	const index = profiles.findIndex((p) => routeKey(p) === routeKey(route));
	const next: TokenProfile = { ...(profiles[index] ?? { provider, model, api }) };
	if (field === "trustReasoningOutput") next.trustReasoningOutput = value === reset ? undefined : value === allow;
	else if (field === "imageReserveTokens")
		next.imageReserveTokens = value === reset ? undefined : value === pauseImages ? "pause" : Number(value);
	else throw Error("Unknown route setting.");
	if (
		next.trustUsage === undefined &&
		next.trustReasoningOutput === undefined &&
		next.imageReserveTokens === undefined &&
		next.encoding === undefined &&
		next.hardInputTokens === undefined
	) {
		if (index >= 0) profiles.splice(index, 1);
	} else if (index >= 0) profiles[index] = next;
	else profiles.push(next);
	return { ...config, tokenProfiles: profiles };
}

// A chooser can outlive a model switch or another Pi process editing this profile.
export async function editRouteSetting(
	ctx: ExtensionCommandContext,
	agentDir: string,
	config: DynamiteConfig,
	route: Route,
	row: PanelRow,
	current: () => Route | undefined,
) {
	if (row.kind !== "choice" || !row.values) return;
	const title = [
		clean(`${route.provider} / ${route.model}`),
		clean(route.api) + " · this route only",
		row.id === "trustReasoningOutput"
			? "Default: reserve matching signed replies.\nPause if output counts are unreliable.\nUsage Delta stays unchanged."
			: `Default: ${DEFAULT_IMAGE_RESERVE} tokens per inline image.\nThis is a local estimate.`,
	].join("\n");
	const selected = await ctx.ui.select(title, ["Keep: " + row.currentValue, ...row.values]);
	if (!selected || !row.values.includes(selected)) return;
	const active = current();
	const latest = readConfig(agentDir);
	if (
		!active ||
		routeKey(route) !== routeKey(active) ||
		route.baseUrl !== active.baseUrl ||
		latest.warnings.length ||
		JSON.stringify(latest.config) !== JSON.stringify(config)
	)
		throw Error("Model or settings changed or invalid. Check /ctx-check and reopen /dynamite route.");
	writeConfig(agentDir, changeRouteSetting(latest.config, route, row.id, selected, agentDir));
	ctx.ui.notify(`${row.label}: ${selected}. See /ctx-check.`);
}
