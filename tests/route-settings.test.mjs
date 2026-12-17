import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { routeCategory, changeRouteSetting, editRouteSetting } from "../src/route-settings.ts";
import { routePolicy } from "../src/admission.ts";

import { DEFAULT_CONFIG, configPath, readConfig, writeConfig } from "../src/config.ts";

const route = {
	provider: "relay",
	model: "gpt-6.3-astra",
	api: "openai-responses",
	contextWindow: 272000,
	maxTokens: 68000,
	baseUrl: "https://private.invalid/v1?secret",
};
const controls = (config, active = route) => routeCategory(config, active).rows;
const select = (config, field, choice, active = route) => {
	const row = controls(config, active).find((row) => row.id === field);
	assert.equal(row.kind, "choice");
	assert(row.values.includes(choice));
	return changeRouteSetting(config, active, field, choice);
};

test("exact route controls preserve other routes, tokenizer, hard cap and adaptive calibration", () => {
	const target = {
		provider: route.provider,
		model: route.model,
		api: route.api,
		encoding: "o200k_base",
		hardInputTokens: 224000,
	};
	const other = { ...target, provider: "second", imageReserveTokens: 1250 };
	const initial = { ...DEFAULT_CONFIG, tokenProfiles: [target, other] };
	const approved = select(initial, "trustReasoningOutput", "Use output reserve");
	assert.equal(routePolicy(approved, route).output, true);
	assert.equal(controls(approved).find(r => r.id === "routeCalibration").currentValue, "Adaptive");
	assert.equal(routePolicy(initial, route).output, true);
	const both = select(approved, "imageReserveTokens", "4096");
	assert.equal(routePolicy(both, route).images, 4096);
	assert.deepEqual(both.tokenProfiles, [
		{ ...target, trustReasoningOutput: true, imageReserveTokens: 4096 },
		other,
	]);
	for (const v of [{ provider: "new" }, { model: "gpt-6.1-sol" }, { api: "openai-codex-responses" }]) {
		const policy = routePolicy(both, { ...route, ...v });
		assert.equal(policy.output, true);
		assert.equal(policy.images, 8192);
		assert.equal(policy.profile, undefined);
	}
	assert.doesNotMatch(JSON.stringify([controls(both), both]), /private|secret/);
});

test("route defaults remove only these overrides and respect explicit off", () => {
	const approved = select(DEFAULT_CONFIG, "trustReasoningOutput", "Use output reserve");
	const both = select(approved, "imageReserveTokens", "8192");
	const images = select(both, "trustReasoningOutput", "Default");
	assert.equal(routePolicy(images, route).output, true);
	assert.equal(routePolicy(images, route).images, 8192);
	assert.equal(select(images, "imageReserveTokens", "Default").tokenProfiles?.length ?? 0, 0);
	const native = { ...route, provider: "openai", baseUrl: "https://api.openai.com/v1" };
	assert.equal(
		routePolicy(select(DEFAULT_CONFIG, "trustReasoningOutput", "Pause on signed reasoning", native), native)
			.output,
		false,
	);
	assert.equal(
		controls(DEFAULT_CONFIG, { ...route, api: "openai-completions" }).find((x) => x.id === "trustReasoningOutput")
			.kind,
		"readonly",
	);
});

test("new routes reserve by default; explicit pauses are local and reset independently", () => {
	const initial = controls(DEFAULT_CONFIG);
	assert.equal(initial.find(r => r.id === "trustReasoningOutput").currentValue, "Reserve (default)");
	assert.equal(initial.find(r => r.id === "imageReserveTokens").currentValue, "8,192 (default)");
	const stop = select(DEFAULT_CONFIG, "trustReasoningOutput", "Pause on signed reasoning");
	const both = select(stop, "imageReserveTokens", "Pause on inline images");
	assert.equal(routePolicy(both, route).output, false);
	assert.equal(routePolicy(both, route).images, undefined);
	const second = routePolicy(both, { ...route, provider: "another" });
	assert(second.output && second.images === 8192);
	const signed = select(both, "imageReserveTokens", "Default");
	assert.equal(routePolicy(signed, route).images, 8192);
	assert.equal(routePolicy(signed, route).output, false);
	assert.equal(select(signed, "trustReasoningOutput", "Default").tokenProfiles.length, 0);
});

test("route editing refuses conflicting identities and invalid values", () => {
	const config = { ...DEFAULT_CONFIG, tokenProfiles: [route, route] };
	assert.throws(() => changeRouteSetting(config, route, "trustReasoningOutput", "Use output reserve"));
	assert.throws(() => changeRouteSetting(DEFAULT_CONFIG, route, "imageReserveTokens", "-1"));
	assert.throws(() => changeRouteSetting(DEFAULT_CONFIG, route, "trustUsage", "true"));
});

test("the selector keeps defaults on Enter and rejects stale route and settings before saving", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "dy-route-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const config = readConfig(dir).config;
	const row = controls(config).find(r => r.id === "trustReasoningOutput");
	let choice = 0;
	const ctx = {
		ui: {
			select: async (title, options) => {
				assert.match(title, /relay \/ gpt-6.3-astra/);
				assert.doesNotMatch(title, /secret|private/);
				return options[choice];
			},
			notify: () => assert.fail("no write expected"),
		},
	};
	const pick = (current = route) => editRouteSetting(ctx, dir, config, route, row, () => current);
	await pick();
	choice = 1;
	for (const change of [
		{ provider: "second" },
		{ model: "gpt-6.1-sol" },
		{ baseUrl: "https://second.invalid/v1" },
	]) {
		await assert.rejects(pick({ ...route, ...change }), /changed/);
	}
	assert(!existsSync(configPath(dir)));
	writeConfig(dir, { ...config, reviewTools: false, showTokenHints: false });
	await assert.rejects(pick(), /changed/);
	assert.equal(readConfig(dir).config.showTokenHints, false);
	assert.equal(readConfig(dir).config.tokenProfiles, undefined);
});
