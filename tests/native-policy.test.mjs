import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture-session.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { configPath, normalizeConfig, readConfig, writeConfig } from "../src/config.ts";
import { feedbackFor } from "../src/feedback.ts";
import * as admission from "../src/admission.ts";

const route = {
	provider: "openai",
	model: "gpt-6.3-astra",
	api: "openai-responses",
	baseUrl: "https://api.openai.com/v1",
	contextWindow: 272000,
	maxTokens: 68000,
};
const proxy = { ...route, baseUrl: "https://api.openai.com/v1.example" };

test("a bad sibling profile cannot erase a cap or restore native reasoning trust", () => {
	const valid = { ...route, hardInputTokens: 30000, encoding: "o200k_base", trustReasoningOutput: false };
	const typo = { ...valid, model: "other", encoding: "unknown" };
	const { config } = normalizeConfig({ tokenProfiles: [valid, typo] });
	const current = admission.routePolicy(config, route);
	assert.equal(current.block, undefined);
	assert.equal(current.profile?.hardInputTokens, 30000);
	assert.equal(current.output, false);
	assert.equal(admission.routePolicy(config, typo).block?.code, "PROFILE");
	assert.equal(admission.routePolicy(normalizeConfig({ tokenProfiles: [valid, { ...typo, model: route.model }] }).config, route).block?.code, "PROFILE");
});

test("unattributable profiles and broken JSON pause requests without overwriting the source", (t) => {
	const f = fixture();
	t.after(() => f.rt.shutdown());
	writeConfig(f.agentDir, f.cfg);
	const path = configPath(f.agentDir);
	for (const raw of ['{"tokenProfiles":[{"encoding":"unknown"}]}', '{"tokenProfiles":42}', '["oops"]', '{"secret":"never-echo-this",']) {
		writeFileSync(path, raw);
		const { config, warnings } = readConfig(f.agentDir);
		assert.doesNotMatch(warnings.join(" "), /never-echo-this/);
		assert.equal(admission.routePolicy(config, route).block?.code, "PROFILE");
		assert.throws(() => writeConfig(f.agentDir, { ...config, reviewTools: false }), /config\.json/);
		assert.equal(readFileSync(path, "utf8"), raw);
	}
	writeConfig(f.agentDir, f.cfg);
	assert.equal(admission.routePolicy(readConfig(f.agentDir).config, route).block, undefined);
});
const rs = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque".repeat(55000) };
function run(t, route, profile, output = 125, wire = rs) {
	const f = fixture();
	t.after(() => f.rt.shutdown());
	f.host.feedbackModel = route;
	if (profile) writeConfig(f.agentDir, { ...f.cfg, tokenProfiles: [{ ...route, ...profile }] });
	f.add("user", "task");
	f.add("assistant", "", {
		...route,
		usage: { output },
		stopReason: "toolUse",
		content: [
			{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify(rs) },
			{ type: "toolCall", name: "read", id: "a", arguments: {} },
		],
	});
	f.add("toolResult", "result", { toolName: "read", toolCallId: "a" });
	f.project();
	const input = [
		{ role: "user", content: "task" },
		wire,
		{ type: "function_call", call_id: "a", name: "read" },
		{ type: "function_call_output", call_id: "a", output: "result" },
	];
	f.rt.admit(f.host, { model: route.model, input }, route);
	return f.rt.lastEstimate;
}
test("Responses reserves only the issuing output across providers, independent of Usage Delta", (t) => {
	const measured = run(t, route);
	assert(measured > 125 && measured < 600);
	assert.equal(feedbackFor({}, route).trustUsage, undefined);
	assert.equal(run(t, proxy), measured);
	assert.equal(run(t, route, { trustUsage: false }), measured);
	assert.equal(run(t, proxy, { trustUsage: false }), measured);
	assert.throws(() => run(t, proxy, { trustReasoningOutput: false }), /Signed reasoning paused/);
	assert.throws(() => run(t, route, { trustReasoningOutput: false, trustUsage: true }), /Signed reasoning paused/);
	assert.throws(() => run(t, route, undefined, 0), /missing output count/);
	assert.throws(() => run(t, route, undefined, 100, { ...rs, id: "other" }), /signature/);
	assert.equal(run(t, proxy, { trustReasoningOutput: true }), measured);
	assert.throws(() => run(t, route, undefined, 125, { ...rs, encrypted_content: "different" }), /signature/);
});
test("a full-window catalog maximum and a missing output field impose no local ceiling", (t) => {
	const f = fixture();
	t.after(() => f.rt.shutdown());
	const selected = { provider: "kimi-coding", model: "k3", api: "openai-completions",
		contextWindow: 1048576, maxTokens: 1048576 };
	f.host.feedbackModel = selected;
	f.add("user", "test");
	const send = (options) => {
		f.project();
		f.rt.admit(f.host, { model: "k3", messages: [{ role: "user", content: "test" }], ...options }, selected);
		f.rt.requestFinished(true);
	};
	assert.match(admission.describeRoute(f.cfg, selected, f.agentDir), /CONDITIONAL.*kimi_k3.*input limit: provider/);
	send({ max_tokens: 1000000 });
	send({ max_completion_tokens: 16384 });
	for (const options of [{}, { max_tokens: 1048576 }, { max_completion_tokens: 1048577 }])
		send(options);
	assert.throws(() => send({ max_tokens: -1 }), /output budget/);
});

test("byte estimates alone cannot offer History Cut; remote state reports an actionable local stop", (t) => {
	const f = fixture();
	t.after(() => f.rt.shutdown());
	const unmapped = { ...route, model: "unmapped-test-model" };
	assert.equal(admission.routePolicy({}, unmapped).countText, undefined);
	f.host.feedbackModel = unmapped;
	f.add("user", "test");
	const send = (payload) => {
		f.project();
		f.rt.admit(f.host, { model: unmapped.model, ...payload }, unmapped);
		f.rt.requestFinished(true);
	};
	const large = { input: [{ role: "user", content: "a".repeat(250000) }] };
	send(large);
	f.rt.authorizeCut(f.host);
	assert.throws(() => send(large), (e) => e.code === "ENCODER" && e.estimate.boundary === "target");
	assert.throws(
		() => send({ input: [], previous_response_id: "old" }),
		(e) => e.code === "HISTORY",
	);
	assert.throws(
		() => send({ input: [{ type: "item_reference", id: "reference" }] }),
		(e) => e.code === "HISTORY",
	);
	send({ input: [], max_output_tokens: 300000 });
});
test("profile config round-trips separate output consent; check reports unavailable routes and duplicate profiles", () => {
	const p = { provider: "other", model: "id", api: route.api, trustReasoningOutput: true };
	const config = normalizeConfig({ tokenProfiles: [p] }).config;
	assert.equal(config.tokenProfiles[0].trustReasoningOutput, true);
	assert(normalizeConfig({ tokenProfiles: [{ ...p, trustReasoningOutput: "true" }] }).warnings.length);
	assert.equal(admission.routePolicy(config, { ...route, ...p }).billing, false);
	assert.equal(admission.routePolicy(config, { ...route, ...p }).output, true);
	assert.equal(admission.routePolicy({}, { ...route, api: "unsupported-api" }).block.code, "PROTOCOL");
	assert.equal(admission.routePolicy({ tokenProfiles: [p, p] }, { ...route, ...p }).block.code, "PROFILE");
});
for (const api of ["openai-completions", "openai-responses"])
	test(
		api + ": automatic inline image allowance is per item; explicit allowance overrides; no network media",
		(t) => {
			const f = fixture();
			t.after(() => f.rt.shutdown());
			const active = { ...proxy, provider: "custom", api };
			f.host.feedbackModel = active;
			f.add("user", "task");
			const send = (
				n,
				url = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
			) => {
				f.project();
				const chat = api === "openai-completions";
				const image = chat
					? { type: "image_url", image_url: { url } }
					: { type: "input_image", image_url: url };
				f.rt.admit(
					f.host,
					{
						model: active.model,
						[chat ? "messages" : "input"]: [{ role: "user", content: Array(n).fill(image) }],
					},
					active,
				);
				f.rt.requestFinished(true);
				return f.rt.lastEstimate;
			};
			assert.equal(send(2) - send(1), 8192);
			assert.throws(() => send(1, "https://example.com/a.png"), /media/);
			assert.throws(() => send(1, "data:image/svg+xml;base64,AAAA"), /media/);
			writeConfig(f.agentDir, { ...f.cfg, tokenProfiles: [{ ...active, imageReserveTokens: 2300 }] });
			assert.equal(send(2) - send(1), 2300);
			writeConfig(f.agentDir, { ...f.cfg, tokenProfiles: [{ ...active, imageReserveTokens: "pause" }] });
			assert.throws(() => send(1), e => e.code === "MEDIA");
		},
	);
