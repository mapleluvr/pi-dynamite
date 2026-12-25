import { localCommand } from "./command.ts";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { routePolicy, type Route, type AdmissionError } from "./admission.ts";
import type { DynamiteConfig } from "./config.ts";
import { routeKey } from "./feedback.ts";
import { card, type Palette } from "./prompt.ts";
import { installVocabulary } from "./install-tokenizer.mjs";
import { dynamiteRoot } from "./store.ts";
import { gptResponses } from "./reasoning.ts";
import { assetFor } from "./tokenizer-families.ts";

type Policy = ReturnType<typeof routePolicy>;
const widget = "dynamite-tokenizer";
const mb = (size: number) => (size / 1_000_000).toFixed(1) + " MB";
const clean = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");

function missing(p: Policy) {
	return p.issue === "asset missing" && p.family ? assetFor(p.family) : undefined;
}

function textStatus(p: Policy) {
	if (p.empirical && !p.issue) return p.status;
	if (p.countText) return "Local counts · " + p.status;
	if (missing(p)) return "Estimate · /ctx-tokenizer";
	if (p.issue === "checksum mismatch") return `${p.family} failed verification. Check /ctx-tokenizer.`;
	if (p.issue) return `${p.family} unavailable. Check /ctx-tokenizer.`;
	return p.status === "estimate (explicit)"
		? "Estimates selected in your profile"
		: "Estimates · no matching tokenizer";
}

export function routeDetails(route: Route, p: Policy, theme?: Palette) {
	const title = `Dynamite  ·  ${clean(route.provider)} / ${clean(route.model)}`;
	if (p.block) return title + "\n" + p.block.message;
	const reasoning =
		p.output === undefined ? "n/a" : p.output ? "Reserve · matched signatures" : "Paused · /dynamite route";
	const rows: [string, string][] = [
		["Text", textStatus(p)],
		[
			"Images",
			p.images ? p.images.toLocaleString("en-US") + " tokens per image (reserve)" : "Paused · /dynamite route",
		],
		...(p.imageSizing ? [["Image sizing", p.imageSizing] as [string, string]] : []),
		["Reasoning", reasoning],
		...(gptResponses({ ...route, protocol: p.resolution.template }) ? [["Replay", p.profile?.reasoningReplay === "selective" ? "Selective · experimental" :
			p.profile?.reasoningReplay === "current_turn" ? "Current turn · requested" : "Default · provider"] as [string, string]] : []),
		["Calibration", "Adaptive · /ctx-info --full"],
		[
			"History Cut",
			!p.countText
				? p.empirical ? "Needs explicit encoding" : "Needs a local tokenizer"
				: p.profile?.hardInputTokens
					? "Auto for verified excess"
					: "Manual",
		],
		["API", clean(route.api)],
		["Template", (p.resolution.template ?? "Unknown") + " · " + p.resolution.source + " · Global"],
	];
	rows.push(["Input limit", p.profile?.hardInputTokens?.toLocaleString("en-US") ?? "Provider enforced"]);
	return card(theme, title, rows);
}

export function pauseNotice(
	code: string,
	stage: "input" | "continuation",
	p?: Policy,
	reason?: string,
	tools: string[] = [],
	estimate?: AdmissionError["estimate"],
) {
	const title = stage === "continuation" ? "Paused after tool execution"
		: code === "PROVIDER_LIMIT" ? "Task paused" : "Task paused before sending";
	let next = reason;
	if (code === "PROTOCOL" && !next) next = "Check /ctx-protocol and choose a compatible template (global).";
	if (code === "ENCODER") {
		if (p?.countText) next = "Local counts available. Resume to check the input limit.";
		else if (p?.empirical) next = "History Cut needs an explicit encoding. Check /ctx-check or switch via /model.";
		else if (p && missing(p)) next = "Get local counts with /ctx-tokenizer.";
		else if (p?.issue) next = "Check /ctx-tokenizer to restore local counts.";
		else next = "Use /ctx-check or switch via /model.";
	}
	if (code === "MEDIA")
		next = p?.images
			? reason ? "Check for inline PNG, JPEG, GIF or WebP images." : "Image reserve set. Continue to recheck this request."
			: "Images paused. Use /dynamite route → Image reserve → Default.";
	if (code === "REASONING") {
		if (!p || p.block) next = "Check /ctx-check or select a compatible model via /model.";
		else if (p.output === undefined) next = "Chat requires no reasoning reserve. Continue to recheck this request.";
		else if (!p.output) next = "Reasoning paused. Use /dynamite route → Signed reasoning → Default.";
		else next = reason
			? "Cannot match the signature or output count. Check the original model."
			: "Output reserve enabled. Continue to recheck this request.";
	}
	if (code === "PROVIDER_LIMIT")
		next = "Provider declined this request. Switch via /model or review /ctx-takeover cut.";
	if (code === "CAPACITY" && !next && !p?.profile?.hardInputTokens)
		next = "Resume with the current model. The provider checks its input limit.";
	if (code === "TAKEOVER" && !next) next = "Review /ctx-takeover before authorizing a cut, or raise the target.";
	return [
		code === "ENCODER" ? title : title + "  ·  " + code,
		...(estimate
			? [
					`Byte estimate ${estimate.total.toLocaleString("en-US")} · ${estimate.boundary} ${estimate.limit.toLocaleString("en-US")}`,
				]
			: code === "ENCODER" && !p?.countText
				? ["Byte estimate over budget."]
				: []),
		...(tools.length
			? ["Saved results: " + tools.slice(0, 8).map(clean).join(", ") + ". Do not repeat these calls."]
			: []),
		clean(next ?? "Use /ctx-check before continuing."),
		"Resume: /ctx-continue  ·  Withdraw: /ctx-cancel",
	].join("\n");
}

function failure(error: unknown) {
	const message = error instanceof Error ? error.message : "";
	const http = /^Tokenizer download failed: (HTTP \d{3})$/.exec(message);
	if (/^Tokenizer (checksum mismatch|exceeds expected size)/.test(message))
		return "Vocabulary could not be verified. Check the pinned file before retrying.";
	if (["ENOSPC", "EACCES", "EROFS", "EPERM"].includes((error as NodeJS.ErrnoException)?.code ?? ""))
		return "Check free space and write access to the Pi profile.";
	if (["ENOTSUP", "EOPNOTSUPP", "EXDEV"].includes((error as NodeJS.ErrnoException)?.code ?? ""))
		return "Use a Pi profile on a filesystem that supports hard links.";
	return (
		(http ? http[1] + ". " : "") + "Check Hugging Face access.\nRetry /ctx-tokenizer or see README (offline)."
	);
}

export function registerTokenizerUI(
	pi: ExtensionAPI,
	agentDir: string,
	current: (ctx: ExtensionContext) => { route?: Route; config: DynamiteConfig },
	isWorker: () => boolean,
	canContinue: (ctx: ExtensionContext) => boolean,
	install = installVocabulary,
) {
	const dir = join(dynamiteRoot(agentDir), "tokenizers");
	const muted = (sha: string) => join(dir, `${sha}.quiet`);
	const seen = new Set<string>();
	let active: AbortController | undefined;
	let hint: string | undefined;
	const interactive = (ctx: ExtensionContext) => ctx.mode === "tui" && ctx.hasUI && !isWorker();
	function clear(ctx: ExtensionContext) {
		if (hint) ctx.ui.setWidget(widget, undefined);
		hint = undefined;
	}
	function reset(ctx: ExtensionContext) {
		if (active) {
			active.abort();
			active = undefined;
			ctx.ui.setWidget(widget, undefined);
		}
		clear(ctx);
	}
	pi.on("session_shutdown", (_, ctx) => reset(ctx));
	pi.on("before_agent_start", (_, ctx) => {
		if (!active) clear(ctx);
	});

	localCommand(pi, "ctx-tokenizer", {
		description: "Check the current text counter or install its verified vocabulary",
		handler: async (args, ctx) => {
			if (!interactive(ctx))
				return ctx.ui.notify(
					"Use /ctx-check here. Install vocabularies in interactive Pi or with scripts/install-tokenizer.mjs.",
				);
			if (active) return ctx.ui.notify("A tokenizer selection is already open.");
			if (args.trim()) return ctx.ui.notify("Use /ctx-tokenizer without arguments for the current model.");
			clear(ctx);
			const { route, config } = current(ctx);
			if (!config.enabled) return ctx.ui.notify("Dynamite is off. Use /dynamite to enable it.");
			if (!route) return ctx.ui.notify("Choose a model with /model first.");
			const p = routePolicy(config, route, agentDir);
			if (p.block) return ctx.ui.notify(p.block.message, "warning");
			const asset = missing(p);
			if (!asset) {
				if (p.issue === "checksum mismatch")
					return ctx.ui.notify(
						`Verification failed · ${p.family}\nCheck the file starting with ${assetFor(p.family!)?.sha256.slice(0, 12)} in dynamite/tokenizers. Move it aside before retrying.`,
						"warning",
					);
				if (p.issue)
					return ctx.ui.notify(
						`Cannot load ${p.family}. Check file permissions and reinstall the plugin with its optional dependencies.`,
						"warning",
					);
				return ctx.ui.notify(`Dynamite · ${textStatus(p)}`);
			}
			const confirmedRoute = routeKey(route);
			const job = new AbortController();
			active = job;
			const matches = () => {
				if (job.signal.aborted) return false;
				const next = current(ctx);
				if (!next.config.enabled || !next.route || routeKey(next.route) !== confirmedRoute) return false;
				const policy = routePolicy(next.config, next.route, agentDir);
				return !policy.block && policy.family === p.family;
			};
			try {
				const download = "Download & verify";
				const hide = "Hide this offer for this vocabulary";
				const title = [
					ctx.ui.theme.fg("accent", `${p.empirical ? "Working estimate" : "Local counts"}  ·  ${p.family}  ·  ${mb(asset.size)}`),
					`huggingface.co/${asset.repo}`,
					asset.license === "other"
						? "License: see repository terms"
						: asset.license.includes("License")
							? asset.license
							: `License: ${asset.license}`,
					"Saved in this profile. No chat text is sent.",
				].join("\n");
				const answer = await ctx.ui.select(title, [download, "Keep estimating for now", hide], {
					signal: job.signal,
					blockedKind: "permission",
				});
				if (job.signal.aborted || (answer !== download && answer !== hide)) return;
				if (!matches()) return ctx.ui.notify("Model or settings changed. Reopen /ctx-tokenizer.");
				if (answer === hide) {
					try {
						mkdirSync(dir, { recursive: true });
						if (!existsSync(muted(asset.sha256)))
							writeFileSync(muted(asset.sha256), "", { flag: "wx", mode: 0o600 });
					} catch {
						return ctx.ui.notify("Could not save this preference. Check Pi profile permissions.", "warning");
					}
					return ctx.ui.notify(`Offer hidden for ${p.family}. You can still use /ctx-tokenizer.`);
				}
				ctx.ui.setWidget(widget, [`Downloading ${p.family}  ·  ${mb(asset.size)}`]);
				await install(dir, asset, { signal: job.signal });
				if (job.signal.aborted) return;
				if (!matches()) return ctx.ui.notify(`${p.family} saved. Check the current model with /ctx-check.`);
				const loaded = routePolicy(current(ctx).config, route, agentDir);
				if (loaded.issue || (!loaded.empirical && !loaded.countText))
					return ctx.ui.notify("Local counts unavailable. Check /ctx-tokenizer for details.", "warning");
				ctx.ui.notify(
					ctx.ui.theme.fg("success", loaded.empirical ? "Working estimate · " + loaded.status : `Local counts are active · ${p.family}`) +
						(!loaded.empirical && canContinue(ctx) ? "\nUse /ctx-continue to resume the paused task." : ""),
				);
			} catch (error) {
				if (!job.signal.aborted) ctx.ui.notify(`Could not install ${p.family}. ${failure(error)}`, "warning");
			} finally {
				if (active === job) {
					active = undefined;
					ctx.ui.setWidget(widget, undefined);
				}
			}
		},
	});
	return {
		clear,
		offer(ctx: ExtensionContext) {
			if (!interactive(ctx) || active) return;
			const { route, config } = current(ctx);
			const policy = config.enabled && route ? routePolicy(config, route, agentDir) : undefined;
			const asset = policy && !policy.block ? missing(policy) : undefined;
			if (asset && hint === asset.sha256) return;
			clear(ctx);
			if (!asset || seen.has(asset.sha256) || existsSync(muted(asset.sha256))) return;
			seen.add(asset.sha256);
			hint = asset.sha256;
			const { theme } = ctx.ui;
			ctx.ui.setWidget(widget, [
				theme.fg("muted", "Token estimates  ·  ") +
					theme.fg("accent", "/ctx-tokenizer") +
					theme.fg("dim", `  ·  ${mb(asset.size)}`),
			]);
		},
	};
}
