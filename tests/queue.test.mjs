import assert from "node:assert/strict";
import { test } from "node:test";

import {
	computeProtectedTail,
	intersectsProtected,
} from "../src/protected-tail.ts";
import {
	evaluateTrigger,
	MAX_TRIGGER_PERCENTAGE,
	QUEUE_THRESHOLD_TOKENS,
	selectTriggerTargets,
	surveyQueue,
} from "../src/queue.ts";
import { estimateMessageTokens } from "../src/tokenizer.ts";

const user = (text) => ({ role: "user", content: [{ type: "text", text }] });

/**
 * Six entries, three steps: e1 [step], e2, e3 [step], e4, e5 [step], e6 — the
 * shape a turn with a tool round trip produces (only the tool result is not a
 * step start).
 */
function entriesWithSteps() {
	return [
		{ entryId: "e1", startsStep: true, tokens: 5 },
		{ entryId: "e2", startsStep: false, tokens: 5 },
		{ entryId: "e3", startsStep: true, tokens: 5 },
		{ entryId: "e4", startsStep: false, tokens: 5 },
		{ entryId: "e5", startsStep: true, tokens: 5 },
		{ entryId: "e6", startsStep: false, tokens: 5 },
	];
}

test("the step rule protects whole steps from the newest backwards", () => {
	const result = computeProtectedTail(entriesWithSteps(), {
		steps: 2,
		tokens: 1,
	});
	assert.deepEqual([...result.ids].sort(), ["e3", "e4", "e5", "e6"]);
	assert.equal(result.boundaryEntryId, "e3");
	assert.equal(result.steps, 2);
});

test("the step floor keeps more than the newest step raw", () => {
	// N > 1 is enforced: asking for one step still protects two, because the
	// newest step is the one that can still be incomplete.
	const result = computeProtectedTail(entriesWithSteps(), {
		steps: 1,
		tokens: 1,
	});
	assert.deepEqual([...result.ids].sort(), ["e3", "e4", "e5", "e6"]);
	assert.equal(result.steps, 2);
});

test("token rule alone can protect more than the step rule", () => {
	const bySteps = computeProtectedTail(entriesWithSteps(), {
		steps: 2,
		tokens: 1,
	});
	assert.deepEqual([...bySteps.ids].sort(), ["e3", "e4", "e5", "e6"]);

	// 21 tokens reaches one entry further back than the step rule alone would.
	const byTokens = computeProtectedTail(entriesWithSteps(), {
		steps: 2,
		tokens: 21,
	});
	assert.deepEqual([...byTokens.ids].sort(), ["e2", "e3", "e4", "e5", "e6"]);
});

test("either rule is enough: a big entry inside the turn window stays protected", () => {
	const entries = [
		{ entryId: "e1", startsStep: true, tokens: 900 },
		{ entryId: "e2", startsStep: false, tokens: 1 },
	];
	const result = computeProtectedTail(entries, { steps: 2, tokens: 1 });
	assert.deepEqual([...result.ids].sort(), ["e1", "e2"]);
});

test("intersectsProtected reports overlap with the tail", () => {
	const protectedIds = new Set(["e3"]);
	assert.equal(intersectsProtected(["e1", "e3"], protectedIds), true);
	assert.equal(intersectsProtected(["e1", "e2"], protectedIds), false);
});

test("queue survey counts only the raw region", () => {
	const survey = surveyQueue({
		pending: [
			{ kind: "message", entryId: "raw" },
			{ kind: "message", entryId: "covered" },
			{ kind: "message", entryId: "protected" },
			{ kind: "message", entryId: "boundary" },
			{ kind: "message", entryId: "gone" },
			{ kind: "block", blockId: 1 },
			{ kind: "block", blockId: 9 },
		],
		visibleIds: new Set(["raw", "covered", "protected", "boundary"]),
		protectedIds: new Set(["protected"]),
		boundaryIds: new Set(["boundary"]),
		coveredIds: new Set(["covered"]),
		tokensByEntry: new Map([
			["raw", 120],
			["covered", 900],
			["protected", 900],
			["boundary", 900],
		]),
		availableBlockIds: new Set([1]),
		reducedBlockIds: new Set(),
	});
	assert.equal(survey.queuedTokens, 120);
	assert.deepEqual(
		survey.items.map((item) => [item.countable, item.reason ?? "ok"]),
		[
			[true, "ok"],
			[false, "covered"],
			[false, "protected"],
			[false, "boundary"],
			[false, "gone"],
			[true, "ok"],
			[false, "not-ready"],
		],
	);
	assert.deepEqual(selectTriggerTargets(survey.items), [
		{ kind: "message", entryId: "raw" },
		{ kind: "block", blockId: 1 },
	]);
});

test("occupancy percentage fires first and is clamped at the cap", () => {
	const fired = evaluateTrigger({
		usage: { tokens: 70000, percent: 70, contextWindow: 100000 },
		occupancy: { mode: "percentage", percentage: 65 },
		queuedTokens: 0,
	});
	assert.equal(fired.trigger, true);
	assert.equal(fired.cause, "occupancy");

	const clamped = evaluateTrigger({
		usage: { percent: 79, contextWindow: 100000 },
		occupancy: { mode: "percentage", percentage: 95 },
		queuedTokens: 0,
	});
	assert.equal(clamped.trigger, false);
	assert.match(clamped.reason, new RegExp(`${MAX_TRIGGER_PERCENTAGE}%`));
});

test("a fixed token target stays exact across catalog windows and missing window metadata", () => {
	for (const contextWindow of [128000, 272000, 1048576, undefined]) {
		const check = tokens => evaluateTrigger({
			usage: { tokens, contextWindow },
			occupancy: { mode: "tokens", tokens: 250000 },
			queuedTokens: QUEUE_THRESHOLD_TOKENS,
		});
		assert.equal(check(249999).trigger, false);
		assert.equal(check(250000).cause, "occupancy");
		assert.equal(check(250000).details.occupancy, "250000 / 250000 tokens");
	}
});

test("reduce queue threshold only substitutes for unavailable occupancy", () => {
	const quiet = evaluateTrigger({
		usage: { percent: 10, contextWindow: 100000 },
		occupancy: { mode: "percentage", percentage: 65 },
		queuedTokens: QUEUE_THRESHOLD_TOKENS - 1,
	});
	assert.equal(quiet.trigger, false);

	const config = { occupancy: { mode: "percentage", percentage: 65 }, queuedTokens: QUEUE_THRESHOLD_TOKENS };
	assert.equal(evaluateTrigger({ ...config, usage: { percent: 10 } }).trigger, false);
	assert.equal(evaluateTrigger({ ...config, usage: { tokens: 10000, contextWindow: 100000 } }).trigger, false);
	const fired = evaluateTrigger({ ...config, usage: undefined });
	assert.equal(fired.trigger, true);
	assert.equal(fired.cause, "reduce-threshold");
});

test("missing usage never fires the occupancy rule", () => {
	const decision = evaluateTrigger({
		usage: undefined,
		occupancy: { mode: "percentage", percentage: 65 },
		queuedTokens: 0,
	});
	assert.equal(decision.trigger, false);
	assert.match(decision.reason, /usage unavailable/);
});

test("placeholder estimator is ~4 characters per token", () => {
	assert.equal(estimateMessageTokens(user("abcdefgh")), 2);
	assert.equal(
		estimateMessageTokens({ role: "assistant", content: "abcdefgh" }),
		2,
	);
});

test("token estimates cover the host-rendered text, not just content parts", () => {
	const bash = {
		role: "bashExecution",
		command: "1234",
		output: "12345678",
		exitCode: 0,
		cancelled: false,
		truncated: false,
	};
	assert.equal(
		estimateMessageTokens(bash),
		Math.ceil("Ran `1234`\n```\n12345678\n```".length / 4),
	);
	assert.equal(
		estimateMessageTokens({ role: "branchSummary", summary: "12345678" }),
		2,
	);
});

test("a step can hold several entries, so a tool result stays with its call", () => {
	// The snapshot computes `startsStep` with the host cut-point rule; here that is
	// spelled out for a tool result that follows its call inside one step.
	const entries = [
		{ entryId: "e1", startsStep: true, tokens: 1 },
		{ entryId: "e2", startsStep: true, tokens: 1 },
		{ entryId: "e3", startsStep: false, tokens: 1 },
	];
	const result = computeProtectedTail(entries, { steps: 2, tokens: 1 });
	assert.deepEqual([...result.ids].sort(), ["e1", "e2", "e3"]);
	assert.equal(result.steps, 2);
});

test("step counting uses the flag, not the message roles", () => {
	const entries = [
		{ entryId: "e1", startsStep: true, tokens: 1 },
		{ entryId: "e2", startsStep: false, tokens: 1 },
	];
	const result = computeProtectedTail(entries, { steps: 2, tokens: 1 });
	assert.deepEqual([...result.ids].sort(), ["e1", "e2"]);
	assert.equal(result.steps, 1);
});
