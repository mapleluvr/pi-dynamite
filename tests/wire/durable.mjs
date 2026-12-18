import { run } from "./run.mjs";
import assert from "node:assert/strict";
for (const api of ["openai-completions", "openai-responses"]) {
	const execute = (scenario, opts) => run({ api, scenario, ...opts });
	const base = await execute("append", {});
	assert(base.rows.slice(1).every((r) => r.hit > 0 && r.changed === "append"));
	const cold = await execute("cold", { enabled: false });
	assert.deepEqual(
		cold.rows.map((r) => [r.total, r.digest]),
		base.rows.map((r) => [r.total, r.digest]),
	);
	assert.equal(cold.hit, 0);
	const review = await execute("review", { review: true });
	assert(review.rows.some((r) => r.review));
	const changes = review.rows.filter((r) => r.deltas.length);

	assert.deepEqual(
		changes.map((r) => r.n),
		[],
		api + ": historical results mutated",
	);
	assert(review.rows.slice(1).every((r) => r.changed === "append"));
	assert.equal(review.fresh, review.shadowFresh);

	const result = await execute("result-only", { reduce: "result", target: 1000 });
	const omission = result.rows.findIndex(r => r.omitted);
	assert(omission >= 4);
	assert(result.rows.slice(omission).every(r => r.linked && !r.source && !r.inventedSpeech));
	const queue = await execute("queued", { reduce: true });
	assert(queue.rows.slice(1).every((r) => r.changed === "append"));
	assert(queue.rows.at(-1).source);
	const apply = await execute("applied", { reduce: true, target: 1000 });
	const cut = apply.rows.findIndex((r) => r.n > 2 && !r.source);
	assert(cut >= 4);
	assert(apply.rows.slice(cut).every(r => r.folded === 1 && !r.omitted && !r.inventedSpeech));
	assert.equal(apply.rows.filter((r) => r.changed !== "append" && r.n > 1).length, 1);
	assert(apply.rows[cut].hit < queue.rows[cut].hit);
	assert(apply.rows[cut + 1].hit > apply.rows[cut].hit);
	assert.deepEqual(
		queue.rows.slice(0, cut).map((r) => r.digest),
		apply.rows.slice(0, cut).map((r) => r.digest),
	);
}
