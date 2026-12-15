import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, verify } from "./live/print-shop.mjs";
import { observe } from "./live/observe.mjs";

test("the long job revises earlier days and checks the raw answer against the next request", (t) => {
	const base = mkdtempSync(join(tmpdir(), "dy-print-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const dir = join(base, "trial");
	create(dir, 6);
	assert.throws(() => create(dir, 6), /EEXIST/);
	const read = (name) => JSON.parse(readFileSync(join(dir, name), "utf8"));
	assert.equal(read("prompts.json").length, 8);
	const paid = new Map();
	for (let day = 1; day <= 6; day++) {
		for (const kind of ["orders", "payments", "changes"]) {
			const { rows } = read(`work/day-${day}-${kind}.json`);
			for (const row of rows) {
				if (kind === "orders") paid.set(row.id, row.units * row.price);
				else if (row.status === "cancelled") assert(paid.delete(row.id));
			}
		}
	}
	const answer = JSON.stringify({
		due: [...paid.values()].reduce((a, b) => a + b, 0),
		exceptions: ["D1-B", "D3-B", "D4-B", "D5-B", "D6-B"],
	});
	assert.equal(paid.has("D2-B"), false);
	const data = read("expected.json");
	assert.deepEqual(JSON.parse(answer), data);
	assert.throws(() => verify(data, answer, []), /next request/);
	const snapshot = (text) => observe([
		{ role: "assistant", content: [{ text: "[#2] " }] },
		{ type: "custom_tool_call_output", output: "[#3] [call #2] ok" },
		{ role: "assistant", content: [{ text }] },
	]);
	assert.throws(() => verify(data, answer, snapshot("[#3] " + answer).hashes), /next request/);
	const request = snapshot(answer);
	assert.equal(request.only, 1);
	assert.equal(request.links, 1);
	assert(!JSON.stringify(request).includes("due"));
	assert.throws(() => verify(data, "{}", request.hashes), /due/);
	assert.throws(() => verify(data, answer, [...request.hashes, "later"]), /next request/);
	verify(data, answer, request.hashes);
});
