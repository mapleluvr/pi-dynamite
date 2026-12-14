import assert from "node:assert/strict";
import { test } from "node:test";

import {
	createBpeEstimator,
	estimateMessageTokens,
	estimateTokens,
	heuristicEstimator,
} from "../src/tokenizer.ts";

const user = (text) => ({ role: "user", content: [{ type: "text", text }] });

test("the default estimator is characters / 4 of the rendered text", () => {
	assert.equal(heuristicEstimator(user("abcdefgh")), 2);
	assert.equal(estimateMessageTokens(user("abc")), 1);
	assert.equal(
		estimateMessageTokens({ role: "assistant", content: "abcdefgh" }),
		2,
	);
});

test("local weights include serialized arguments of arbitrary plugin calls even with no assistant text", () => {
  const args = {nested:[{patch:"body".repeat(2500)}]};
  const message = {role:"assistant",content:[{type:"toolCall",name:"custom",arguments:args}]};
  const json = JSON.stringify(args);
  assert.equal(estimateMessageTokens(message), Math.ceil(json.length/4));
  assert.equal(createBpeEstimator(s=>s.length)(message),json.length);
});

test("rendered fields count, not only content parts", () => {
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

test("estimateTokens sums an estimator over messages", () => {
	assert.equal(estimateTokens([user("abcdefgh"), user("abcdefgh")]), 4);
	assert.equal(
		estimateTokens([], () => 1_000_000),
		0,
	);
});

test("a real tokenizer plugs in through the encoder, not an import", () => {
	const seen = [];
	const estimate = createBpeEstimator((text) => {
		seen.push(text);
		return text.split(/\s+/).length;
	});
	assert.equal(estimate(user("one two three")), 3);
	assert.deepEqual(seen, ["one two three"]);

	// Per-model overhead (chat framing) can be carried along.
	const withOverhead = createBpeEstimator((text) => text.length, {
		perMessage: 4,
	});
	assert.equal(withOverhead(user("abc")), 7);
});

test("a tokenizer never reports negative tokens", () => {
	assert.equal(createBpeEstimator(() => -5)(user("abc")), 0);
	assert.equal(createBpeEstimator(() => -5, { perMessage: 2 })(user("abc")), 2);
});
