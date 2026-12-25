import { bindProtocol, protocol } from "./protocol.ts";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_IMAGE_RESERVE, routePolicy, type Route } from "./admission.ts";
import { readConfig, writeConfig, type DynamiteConfig, type TokenProfile } from "./config.ts";
import { routeKey } from "./feedback.ts";
import type { PanelCategory, PanelRow } from "./panel.ts";
import { modelIdentity } from "./tokenizer-families.ts";
import type { DynamiteStatus } from "./runtime.ts";
import { gptResponses } from "./reasoning.ts";

const currentTurn = "Current turn";
const selective = "Selective (experimental)";
const allow = "Use output reserve";
const pause = "Pause on signed reasoning";
const pauseImages = "Pause on inline images";
const reset = "Default";
const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");

export function routeCategory(config: DynamiteConfig, route: Route, agentDir?: string, status?: DynamiteStatus): PanelCategory {
	route = bindProtocol(route, config.protocolTemplates);
	const p = routePolicy(config, route, agentDir);
	const identity = modelIdentity(route);
	const scope = "Overrides apply only to this provider, model ID and API.";
	const readonly = (id: string, label: string, value: string, description = scope): PanelRow => ({
		id,
		label,
		description,
		currentValue: clean(value),
		kind: "readonly",
	});
	const rows: PanelRow[] = [
		readonly("routeProvider", "Provider", route.provider),
		readonly("routeModel", "Model ID", route.model),
		readonly("routeApi", "API", route.api),
		readonly("routeProtocol", "Protocol", (p.resolution.template ?? "Unknown") + " · " + p.resolution.source,
			"Global · /ctx-protocol <template>"),
		readonly("routeIdentity", "Meter ID", identity.id + (identity.source === "provider alias" ? " · alias" : ""),
			"Metering lookup only. Requests use the original model ID."),
	];
	if (p.block) rows.push(readonly("routeError", "Check /ctx-check", p.block.code));
	else {
		const budget = status?.meter.imageBudget;
		const sizing = budget && protocol(route) !== "openai-completions"
			? "Adaptive · ~" + budget.tier.toLocaleString("en-US") + (budget.clip ? " · tiled" : "")
			: p.imageSizing;
		rows.push(
			readonly("routeText", "Text estimate", p.issue ? p.family + " · /ctx-tokenizer" : p.status,
				p.issue ?? "Working estimate for the projected context."),
			readonly("imageSizing", "Image estimate", sizing ?? "Reserve fallback",
				"Working estimate for new images. The send reserve is separate."),
			readonly("routeCalibration", "Calibration", status?.occupancy?.state ?? "Adaptive",
				"Automatic per-route calibration. See /ctx-info --full for evidence."),
		);
		const signed = p.output !== undefined;
		const value = p.profile?.trustReasoningOutput;
		const image = p.profile?.imageReserveTokens;
		rows.push(
			{
				id: "trustReasoningOutput",
				label: "Signed reasoning",
				kind: signed ? "choice" : "readonly",
				description: signed ? "Send check · reserve the output once per matching signed reply." : "Chat uses no signed reserve.",
				currentValue: !signed
					? "n/a"
					: (p.output ? "Reserve" : "Pause") + (value === undefined ? " (default)" : ""),
				values: [allow, pause, reset],
			},
			{
				id: "imageReserveTokens",
				label: "Image reserve",
				kind: "choice",
				description: "Send check · allowance per inline image, separate from working estimates.",
				currentValue: (p.images ? p.images.toLocaleString("en-US") : "Pause") + (image === undefined ? " (default)" : ""),
				values: [...new Set([
					String(DEFAULT_IMAGE_RESERVE), "4096", "16384",
					...(typeof image === "number" ? [String(image)] : []), pauseImages, reset,
				])],
			},
		);
		rows.push(readonly("routeLimit", "Input limit", p.profile?.hardInputTokens?.toLocaleString("en-US") ?? "Provider enforced",
			"The cleanup trigger and goal leave sending limits unchanged."));
		if (gptResponses(route)) rows.push({
			id: "reasoningReplay", label: "Reasoning replay", kind: "choice",
			currentValue: p.profile?.reasoningReplay === "selective" ? selective :
				p.profile?.reasoningReplay === "current_turn" ? currentTurn : reset,
			description: "Current turn asks the server to skip older turns. Selective allows per-step removal; providers may reject it.",
			values: [reset, currentTurn, selective],
		});
	}
	return { id: "route", label: "Model & Route", rows };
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
	else if (field === "reasoningReplay")
		next.reasoningReplay = value === reset ? undefined : value === currentTurn ? "current_turn" : "selective";
	else if (field === "imageReserveTokens")
		next.imageReserveTokens = value === reset ? undefined : value === pauseImages ? "pause" : Number(value);
	else throw Error("Unknown route setting.");
	if (
		next.trustReasoningOutput === undefined && next.reasoningReplay === undefined &&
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
		row.id === "reasoningReplay" ? row.description + "\nIf rejected, restore Default and retry." : row.id === "trustReasoningOutput"
			? "Default: reserve matching signed replies.\nPause if output counts are unreliable."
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
