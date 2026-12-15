import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_CONFIG, normalizeConfig } from "../src/config.ts";

import {
	applyPanelChange,
	COMPRESSION_ATTEMPTS_ROW_ID,
	COMPRESSION_FALLBACK_MODELS_ROW_ID,
	COMPRESSION_MODEL_ROW_ID,
	COMPRESSION_SESSION_FALLBACK_ROW_ID,
	compressorModelChoices,
	modelReferences,
	panelCategories,
	panelRows,
	SESSION_MODEL_CHOICE,
	statusCategory,
	statusRows,
} from "../src/panel.ts";

test("every row has an id, a label and a description", () => {
	const rows = panelRows(DEFAULT_CONFIG);
	assert.ok(rows.length >= 9);
	for (const row of rows) {
		assert.ok(row.id, "row id");
		assert.ok(row.label, `label for ${row.id}`);
		assert.ok(row.description.length > 10, `description for ${row.id}`);
	}
});

test("the model row is the only one without cyclable values", () => {
	const rows = panelRows(DEFAULT_CONFIG);
	const withoutValues = rows.filter((row) => !row.values);
	assert.deepEqual(
		withoutValues.map((row) => row.id).sort(),
		[COMPRESSION_MODEL_ROW_ID, COMPRESSION_FALLBACK_MODELS_ROW_ID].sort(),
	);
	assert.equal(
		rows.find((row) => row.id === COMPRESSION_MODEL_ROW_ID).currentValue,
		SESSION_MODEL_CHOICE,
	);
});

test("only the active threshold mode shows a value", () => {
	const percentage = Object.fromEntries(
		panelRows(DEFAULT_CONFIG).map((row) => [row.id, row.currentValue]),
	);
	assert.equal(percentage.thresholdMode, "percentage");
	assert.equal(percentage.thresholdPercentage, "65");
	assert.equal(percentage.thresholdTokens, "");

	const tokens = Object.fromEntries(
		panelRows({
			...DEFAULT_CONFIG,
			threshold: { mode: "tokens", tokens: 200000 },
		}).map((row) => [row.id, row.currentValue]),
	);
	assert.equal(tokens.thresholdMode, "tokens");
	assert.equal(tokens.thresholdPercentage, "");
	assert.equal(tokens.thresholdTokens, "200000");
});

test("every advertised value round-trips through applyPanelChange", () => {
	for (const row of panelRows(DEFAULT_CONFIG)) {
		if (!row.values) continue;
		const next = applyPanelChange(DEFAULT_CONFIG, row.id, row.values[0]);
		const shown = panelRows(next).find((candidate) => candidate.id === row.id);
		// The inactive threshold row shows no value and ignores edits, so only its
		// own mode round-trips.
		if (row.id === "thresholdTokens" || row.id === "thresholdPercentage") {
			const active =
				next.threshold.mode === "percentage"
					? "thresholdPercentage"
					: "thresholdTokens";
			assert.equal(shown.currentValue, row.id === active ? row.values[0] : "");
			continue;
		}
		assert.equal(
			shown.currentValue,
			row.values[0],
			`${row.id} = ${row.values[0]}`,
		);
	}
});

test("editing the inactive threshold row is a no-op", () => {
	// DEFAULT_CONFIG uses percentage; a tokens edit must not switch the mode.
	assert.deepEqual(
		applyPanelChange(DEFAULT_CONFIG, "thresholdTokens", "100000"),
		DEFAULT_CONFIG,
	);
	const asTokens = {
		...DEFAULT_CONFIG,
		threshold: { mode: "tokens", tokens: 200000 },
	};
	assert.deepEqual(
		applyPanelChange(asTokens, "thresholdPercentage", "70"),
		asTokens,
	);
});

test("the compression cap never drops below the minimum window", () => {
	const next = applyPanelChange(
		DEFAULT_CONFIG,
		"compressionMaxWindowTokens",
		"30000",
	);
	assert.equal(next.compressionMaxWindowTokens, 30000);
	const low = applyPanelChange(
		{ ...DEFAULT_CONFIG, compressionWindowTokens: 50000 },
		"compressionMaxWindowTokens",
		"30000",
	);
	assert.equal(low.compressionMaxWindowTokens, 50000);
});

test("raising the minimum window raises the cap with it", () => {
	const config = {
		...DEFAULT_CONFIG,
		compressionWindowTokens: 5000,
		compressionMaxWindowTokens: 30000,
	};
	const next = applyPanelChange(config, "compressionWindowTokens", "60000");
	assert.equal(next.compressionWindowTokens, 60000);
	assert.equal(next.compressionMaxWindowTokens, 60000);
	// A smaller minimum leaves the cap alone.
	const lower = applyPanelChange(next, "compressionWindowTokens", "20000");
	assert.equal(lower.compressionMaxWindowTokens, 60000);
});

test("switching threshold mode keeps the active side's value", () => {
	const asTokens = applyPanelChange(DEFAULT_CONFIG, "thresholdMode", "tokens");
	assert.deepEqual(asTokens.threshold, { mode: "tokens", tokens: 200000 });
	const back = applyPanelChange(
		{ ...asTokens, threshold: { mode: "tokens", tokens: 250000 } },
		"thresholdMode",
		"percentage",
	);
	assert.deepEqual(back.threshold, { mode: "percentage", percentage: 65 });
	const kept = applyPanelChange(DEFAULT_CONFIG, "thresholdPercentage", "75");
	assert.deepEqual(kept.threshold, { mode: "percentage", percentage: 75 });
});

test("fixed working targets offer 200k, 250k and exact custom values", () => {
	const fixed = applyPanelChange(DEFAULT_CONFIG, "thresholdMode", "tokens");
	const row = panelRows(fixed).find(r => r.id === "thresholdTokens");
	for (const value of ["200000", "250000"]) assert.ok(row.values.includes(value), value);
	for (const [input, tokens] of [["250000", 250000], ["225k", 225000], [" 225K ", 225000], ["245760", 245760]]) {
		const updated = applyPanelChange(fixed, row.id, input);
		assert.deepEqual(normalizeConfig(updated).config.threshold, { mode: "tokens", tokens });
	}
	for (const value of ["0", "-1", "1.5", "2.5k", "20kk", "0x10", "1e5", "9007199254741k"])
		assert.throws(() => applyPanelChange(fixed, row.id, value), value);
	for (const tokens of [1.5, Number.MAX_SAFE_INTEGER + 1]) {
		const invalid = normalizeConfig({ threshold: { mode: "tokens", tokens } });
		assert.ok(invalid.warnings.length);
		assert.deepEqual(invalid.config.threshold, DEFAULT_CONFIG.threshold);
	}
});

test("the default tail protects five steps or 10k tokens and respects saved values", () => {
	const { config } = normalizeConfig({});
	const rows = Object.fromEntries(
		panelRows(config).map((row) => [row.id, row.currentValue]),
	);
	assert.equal(rows.protectedSteps, "5");
	assert.equal(rows.protectedTokens, "10000");

	const saved = { steps: 10, tokens: 20000 };
	assert.deepEqual(normalizeConfig({ protectedTail: saved }).config.protectedTail, saved);
});

test("protected tail rows change one side at a time", () => {
	const next = applyPanelChange(DEFAULT_CONFIG, "protectedSteps", "10");
	assert.deepEqual(next.protectedTail, { steps: 10, tokens: 10000 });
	const updated = applyPanelChange(next, "protectedTokens", "20000");
	assert.deepEqual(updated.protectedTail, { steps: 10, tokens: 20000 });
});

test("the model row sets and clears the override", () => {
	const set = applyPanelChange(
		DEFAULT_CONFIG,
		COMPRESSION_MODEL_ROW_ID,
		"anthropic/claude-haiku-4-5",
	);
	assert.equal(set.compressionModel, "anthropic/claude-haiku-4-5");
	const cleared = applyPanelChange(
		set,
		COMPRESSION_MODEL_ROW_ID,
		SESSION_MODEL_CHOICE,
	);
	assert.equal("compressionModel" in cleared, false);
});

test("bad input throws instead of corrupting the config", () => {
	assert.throws(
		() => applyPanelChange(DEFAULT_CONFIG, "protectedSteps", "0"),
		/positive integer/,
	);
	assert.throws(
		() => applyPanelChange(DEFAULT_CONFIG, "protectedTokens", "many"),
		/positive integer/,
	);
	assert.throws(
		() => applyPanelChange(DEFAULT_CONFIG, "enabled", "yes"),
		/expected on\/off/,
	);
	assert.throws(
		() => applyPanelChange(DEFAULT_CONFIG, "nope", "x"),
		/unknown setting/,
	);
	assert.throws(
		() => applyPanelChange(DEFAULT_CONFIG, COMPRESSION_MODEL_ROW_ID, "   "),
		/empty model choice/,
	);
});

test("compression thinking level is configurable and can inherit the session level", () => {
	const rowId = "compressionThinkingLevel";
	const sessionLevel = "(session level)";
	const row = panelRows(DEFAULT_CONFIG).find(
		(candidate) => candidate.id === rowId,
	);
	assert.ok(row);
	assert.equal(row.currentValue, sessionLevel);
	assert.ok(row.values.includes("max"));

	const configured = applyPanelChange(
		DEFAULT_CONFIG,
		rowId,
		"max",
	);
	assert.equal(configured.compressionThinkingLevel, "max");
	const inherited = applyPanelChange(
		configured,
		rowId,
		sessionLevel,
	);
	assert.equal("compressionThinkingLevel" in inherited, false);
});

test("config accepts supported compression thinking levels and rejects unknown ones", async () => {
	const { config: configured } = normalizeConfig({ compressionThinkingLevel: "max" });
	assert.equal(configured.compressionThinkingLevel, "max");

	const invalid = normalizeConfig({ compressionThinkingLevel: "turbo" });
	assert.equal(invalid.config.compressionThinkingLevel, undefined);
	assert.ok(invalid.warnings.some((warning) => warning.includes("compressionThinkingLevel")));
});
test("compression context steps are configurable", () => {
	const { config, warnings } = normalizeConfig({ compressionContextSteps: 6 });
	assert.equal(config.compressionContextSteps, 6);
	assert.deepEqual(warnings, []);

	// 0 is a real setting: it turns the previous-context section off.
	assert.equal(
		normalizeConfig({ compressionContextSteps: 0 }).config.compressionContextSteps,
		0,
	);

	const bad = normalizeConfig({ compressionContextSteps: -2 });
	assert.equal(
		bad.config.compressionContextSteps,
		DEFAULT_CONFIG.compressionContextSteps,
	);
	assert.match(bad.warnings.join(" "), /compressionContextSteps/);

	const rows = panelRows(DEFAULT_CONFIG);
	const row = rows.find((entry) => entry.id === "compressionContextSteps");
	assert.ok(row, "panel row for compressionContextSteps");
	assert.equal(applyPanelChange(DEFAULT_CONFIG, row.id, "6").compressionContextSteps, 6);
});

test("the compression model fallback settings round-trip", () => {
	const rows = Object.fromEntries(
		panelRows(DEFAULT_CONFIG).map((row) => [row.id, row]),
	);
	assert.equal(rows[COMPRESSION_ATTEMPTS_ROW_ID].currentValue, "3");
	assert.equal(rows[COMPRESSION_FALLBACK_MODELS_ROW_ID].currentValue, "(none)");
	assert.equal(rows[COMPRESSION_SESSION_FALLBACK_ROW_ID].currentValue, "off");
	assert.equal(
		applyPanelChange(DEFAULT_CONFIG, COMPRESSION_ATTEMPTS_ROW_ID, "5")
			.compressionAttemptsPerModel,
		5,
	);
	assert.deepEqual(
		applyPanelChange(
			DEFAULT_CONFIG,
			COMPRESSION_FALLBACK_MODELS_ROW_ID,
			"openai/gpt-4o, anthropic/claude-haiku",
		).compressionFallbackModels,
		["openai/gpt-4o", "anthropic/claude-haiku"],
	);
	assert.equal(
		applyPanelChange(
			DEFAULT_CONFIG,
			COMPRESSION_SESSION_FALLBACK_ROW_ID,
			"on",
		).compressionFallbackToSessionModel,
		true,
	);
});

test("config normalizes fallback models and attempts", () => {
	const { config, warnings } = normalizeConfig({
		compressionAttemptsPerModel: 4,
		compressionFallbackModels: ["x/y", "z/w"],
		compressionFallbackToSessionModel: true,
	});
	assert.equal(config.compressionAttemptsPerModel, 4);
	assert.deepEqual(config.compressionFallbackModels, ["x/y", "z/w"]);
	assert.equal(config.compressionFallbackToSessionModel, true);
	assert.deepEqual(warnings, []);
});
test("changes never mutate the input config", () => {
	const before = JSON.stringify(DEFAULT_CONFIG);
	applyPanelChange(DEFAULT_CONFIG, "protectedSteps", "30");
	applyPanelChange(DEFAULT_CONFIG, COMPRESSION_MODEL_ROW_ID, "x/y");
	assert.equal(JSON.stringify(DEFAULT_CONFIG), before);
});

test("settings are grouped into ordered categories", () => {
	const categories = panelCategories(DEFAULT_CONFIG);
	assert.deepEqual(
		categories.map((category) => category.id),
		["general", "trigger", "protected-tail", "compression-window", "compressor"],
	);
	for (const category of categories) {
		assert.ok(category.label.length > 0, `label for ${category.id}`);
		assert.ok(category.rows.length > 0, `rows for ${category.id}`);
	}
	const ids = Object.fromEntries(
		categories.map((category) => [
			category.id,
			category.rows.map((row) => row.id),
		]),
	);
	assert.deepEqual(ids.general, ["enabled", "autoCompress"]);
	assert.deepEqual(ids.trigger, [
		"thresholdMode",
		"thresholdPercentage",
		"thresholdTokens",
		"queueThresholdTokens",
	]);
	assert.deepEqual(ids["protected-tail"], ["protectedSteps", "protectedTokens"]);
	assert.deepEqual(ids["compression-window"], [
		"compressionWindowTokens",
		"compressionMaxWindowTokens",
		"compressionContextSteps",
	]);
	assert.deepEqual(ids.compressor, [
		COMPRESSION_MODEL_ROW_ID,
		"compressionThinkingLevel",
		"compressionMaxOutputTokens",
		COMPRESSION_ATTEMPTS_ROW_ID,
		COMPRESSION_FALLBACK_MODELS_ROW_ID,
		COMPRESSION_SESSION_FALLBACK_ROW_ID,
	]);
});

test("panelRows stays the flattened category view", () => {
	const flattened = panelCategories(DEFAULT_CONFIG).flatMap(
		(category) => category.rows,
	);
	assert.deepEqual(
		panelRows(DEFAULT_CONFIG).map((row) => row.id),
		flattened.map((row) => row.id),
	);
});

test("the inactive threshold row is flagged instead of silently blank", () => {
	const byId = Object.fromEntries(
		panelRows(DEFAULT_CONFIG).map((row) => [row.id, row]),
	);
	assert.equal(byId.thresholdPercentage.inactive, undefined);
	assert.equal(byId.thresholdTokens.inactive, true);
	// The value stays empty so the select-based fallback is unchanged.
	assert.equal(byId.thresholdTokens.currentValue, "");

	const asTokens = Object.fromEntries(
		panelRows({
			...DEFAULT_CONFIG,
			threshold: { mode: "tokens", tokens: 200000 },
		}).map((row) => [row.id, row]),
	);
	assert.equal(asTokens.thresholdTokens.inactive, undefined);
	assert.equal(asTokens.thresholdPercentage.inactive, true);
});

test("every settings row declares how its value is collected", () => {
	const kinds = Object.fromEntries(
		panelRows(DEFAULT_CONFIG).map((row) => [row.id, row.kind]),
	);
	for (const [id, kind] of Object.entries(kinds)) {
		assert.ok(
			["choice", "model", "model-list"].includes(kind),
			`${id} kind ${kind}`,
		);
	}
	assert.equal(kinds[COMPRESSION_MODEL_ROW_ID], "model");
	assert.equal(kinds[COMPRESSION_FALLBACK_MODELS_ROW_ID], "model-list");
	assert.equal(kinds.enabled, "choice");
});

test("status rows report runtime state", () => {
	const byId = Object.fromEntries(
		statusRows({
			occupancy: { tokens: 128055, percent: 64, contextWindow: 200000 },
			blocks: { count: 3, throughStep: 47 },
			queue: { count: 2, tokens: 4000 },
			compression: "in flight",
			lastRun: {
				outcome: "accepted",
				stepRange: "12-19",
				input: 60150,
				output: 6484,
			},
		}).map((row) => [row.id, row]),
	);
	assert.equal(byId.occupancy.currentValue, "128,055 / 200,000 (64%)");
	assert.equal(byId.blocks.currentValue, "3 blocks · through step 47");
	assert.equal(byId.queue.currentValue, "2 items · 4,000 tok");
	assert.equal(byId.compression.currentValue, "in flight");
	assert.equal(
		byId.lastRun.currentValue,
		"accepted · steps 12-19 · 60,150 in / 6,484 out",
	);
	assert.equal(byId.lastFailure.currentValue, "(none)");
	assert.equal(byId.occupancy.kind, "readonly");
});

test("status rows degrade when nothing has happened yet", () => {
	const rows = Object.fromEntries(
		statusRows({
			blocks: { count: 0, throughStep: 0 },
			queue: { count: 0, tokens: 0 },
			compression: "idle",
		}).map((row) => [row.id, row]),
	);
	assert.equal(rows.occupancy.currentValue, "(no usage yet)");
	assert.equal(rows.blocks.currentValue, "0 blocks");
	assert.equal(rows.lastRun.currentValue, "(none)");
	assert.equal(rows.lastFailure.currentValue, "(none)");
});

test("the status category carries the action rows after the read-only ones", () => {
	const category = statusCategory({
		blocks: { count: 0, throughStep: 0 },
		queue: { count: 0, tokens: 0 },
		compression: "idle",
	});
	assert.equal(category.id, "status");
	assert.ok(category.label.length > 0);
	assert.deepEqual(
		category.rows
			.filter((row) => row.kind === "action")
			.map((row) => row.id),
		["triggerNow", "reduceMessages", "resetDefaults"],
	);
	assert.equal(category.rows.at(-1).kind, "action");
});

test("model choices come only from providers with configured auth", () => {
	// `getAll()` lists models whose provider has no credentials; offering those
	// would let a user pick a compressor that cannot authenticate.
	let getAllCalled = false;
	const registry = {
		getAvailable: () => [
			{ provider: "b", id: "beta" },
			{ provider: "a", id: "alpha" },
			{ provider: "b", id: "beta" },
			{ provider: "", id: "broken" },
			{ provider: "c", id: "" },
		],
		getAll: () => {
			getAllCalled = true;
			return [{ provider: "no-key", id: "unusable" }];
		},
	};
	assert.deepEqual(modelReferences(registry), ["a/alpha", "b/beta"]);
	assert.equal(getAllCalled, false, "getAll() must never be consulted");
});

test("model choices survive an empty or absent registry", () => {
	assert.deepEqual(modelReferences({ getAvailable: () => [] }), []);
});

test("compressor model choices never insert a blank option", () => {
	// The fallback-list branch passes "" as the current value; treating that as a
	// real model would add an unlabeled, unselectable row to the selector.
	const registry = { getAvailable: () => [{ provider: "a", id: "alpha" }] };
	assert.deepEqual(compressorModelChoices(registry, ""), [
		SESSION_MODEL_CHOICE,
		"a/alpha",
	]);
	assert.deepEqual(compressorModelChoices(registry, undefined), [
		SESSION_MODEL_CHOICE,
		"a/alpha",
	]);
});

test("compressor model choices keep a configured model that is no longer available", () => {
	const registry = { getAvailable: () => [{ provider: "a", id: "alpha" }] };
	// A setting must not silently disappear just because the provider is gone.
	assert.deepEqual(compressorModelChoices(registry, "gone/model"), [
		SESSION_MODEL_CHOICE,
		"gone/model",
		"a/alpha",
	]);
	// Already-present values and the sentinel are not duplicated.
	assert.deepEqual(compressorModelChoices(registry, "a/alpha"), [
		SESSION_MODEL_CHOICE,
		"a/alpha",
	]);
	assert.deepEqual(compressorModelChoices(registry, SESSION_MODEL_CHOICE), [
		SESSION_MODEL_CHOICE,
		"a/alpha",
	]);
});
