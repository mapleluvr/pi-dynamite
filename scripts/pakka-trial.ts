/** Single-owner Pakka trial. Load this LAST in the extension allowlist. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerDynamite } from "../index.ts";
import { readConfig } from "../src/config.ts";
import { feedbackFor } from "../src/feedback.ts";

export default function pakka(pi: ExtensionAPI) {
	const root = process.env.PI_DYNAMITE_TRIAL;
	if (!root) throw Error("Use Start-Pakka.ps1 to select the isolated profile");
	registerDynamite(pi, root, (ctx) => {
		const { config, warnings } = readConfig(root);
		const route = config.tokenProfiles?.filter(
			(p) => p.provider === "openai" && p.api === "openai-responses" && p.model === "gpt-6.3-astra",
		);
		if (
			!ctx.isProjectTrusted() ||
			!config.enabled ||
			config.autoCompress ||
			warnings.length ||
			ctx.model?.api !== "openai-responses" ||
			ctx.model.provider !== "openai" ||
			ctx.model.id !== "gpt-6.3-astra" ||
			route?.length !== 1 ||
			!route[0].hardInputTokens ||
			!route[0].imageReserveTokens ||
			route[0].encoding !== "o200k_base" ||
			!route[0].trustUsage ||
			!feedbackFor(config, route[0]).countText
		)
			throw Error(
				"Pakka trial paused: verify project trust, the fixed model, tokenizer and self-management settings before retrying.",
			);
	});
	pi.on("cache_warming_decision", () => ({ action: "stop" }));
	pi.on("session_before_compact", () => ({ cancel: true }));
	pi.on("session_start", (_event, ctx) => {
		const { config, warnings } = readConfig(root);
		const { provider, id: model, api, contextWindow, maxTokens } = ctx.model!;
		const profile = feedbackFor(config, { provider, model, api });
		const tools = pi.getActiveTools().sort();
		const prompt = ctx.getSystemPrompt();
		const routes = config.tokenProfiles?.filter(
			(p) => p.provider === provider && p.model === model && p.api === api,
		);
		const selected = routes?.length === 1 ? routes[0] : undefined;
		const report = {
			provider,
			model,
			api,
			contextWindow,
			maxTokens,
			tools,
			warnings,
			hardInputTokens: selected?.hardInputTokens,
			imageReserveTokens: selected?.imageReserveTokens,
			skill: prompt.includes("<name>dynamite-memory</name>"),
			owners: pi
				.getAllTools()
				.map((t) => t.name)
				.filter((n) => n.startsWith("ctx_"))
				.sort(),
			workspace: prompt.includes("pakka-works 工作区规范"),
			trusted: ctx.isProjectTrusted(),
			stray: /<magic_context>|<project-memory>|ctx_memory|ctx_note/i.test(prompt),
			enabled: config.enabled,
			auto: config.autoCompress,
			target: config.threshold,
			encoding: profile.countText?.("hi ".repeat(9000)),
			usage: profile.trustUsage?.({ provider, model, api }),
		};
		if (process.env.PI_DYNAMITE_AUDIT === "1") ctx.ui.notify("DY_CHECK " + JSON.stringify(report), "info");
		else ctx.ui.setStatus("pi-dynamite", "D · Pakka · self-managed");
	});
}
