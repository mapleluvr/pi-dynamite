import test from "node:test";
import assert from "node:assert/strict";
import { PrefixCache, wireSegments } from "./wire/cache.mjs";

const tokenIds = (n) => Array.from({ length: n }, (_, i) => i);
function trace(id, n, alternate = 0) {
	const ids = tokenIds(n);
	if (alternate) ids[alternate] = -2;
	return [{ name: id, tokens: ids }];
}
test("partial message match, quantization, historical branches, cache scope and expiry", () => {
	const c = new PrefixCache({ ttl: 10 });
	const charge = (n, now, alt = 0, key = "s") => c.observe(key, trace("msg", n, alt), now);
	assert.equal(charge(1023, 0).hit, 0);
	assert.equal(charge(1024, 1).hit, 0);
	assert.equal(charge(1500, 2).hit, 1024);
	assert.equal(charge(2200, 3).hit, 1408);
	const rewrite = charge(2100, 4, 1122);
	assert.equal(rewrite.hit, 1024);
	assert.equal(rewrite.lcp, 1122);
	assert.equal(rewrite.changed, "msg");
	assert.equal(charge(2500, 5).hit, 2176);
	assert.equal(charge(2500, 6, 0, "other").hit, 0);
	assert.equal(charge(2500, 15).hit, 0);
});
test("key, model, endpoint and harness partition; transport settings excluded", () => {
	const body = {
		model: "p",
		tools: [{ description: " long".repeat(2200) }],
		messages: [{ role: "user", content: "ok" }],
	};
	const c = new PrefixCache();
	const send = (extra = {}, scope = "a") =>
		c.request("/v1/chat/completions", { ...body, ...extra }, scope, 0);
	assert.equal(send().hit, 0);
	assert(send({ stream: true, temperature: 0.1 }).hit >= 2048);
	assert.equal(send({ model: "new" }).hit, 0);
	assert.equal(send({ prompt_cache_key: "x" }).hit, 0);
	assert.equal(send({}, "b").hit, 0);
	assert.equal(c.request("/v1/responses", { ...body, input: body.messages }, "a", 0).hit, 0);
	assert.equal(send({ tools: [{ description: " changed" }] }).hit, 0);
	assert.throws(() => wireSegments("/v1/responses", { model: "p", previous_response_id: "r", input: [] }));
});
test("cache reads actual retained prefix, never counts the common suffix", () => {
	const c = new PrefixCache();
	const prefix = { name: "instructions", tokens: tokenIds(2020) };
	const part = { name: "tool", tokens: tokenIds(100) };
	const tail = { name: "read", tokens: tokenIds(4000) };
	c.observe("x", [prefix, part, tail], 0);
	const b = c.observe("x", [prefix, { ...part, tokens: [-1] }, tail], 1);
	assert.equal(b.hit, 1920);
	assert.equal(b.changed, "tool");
	assert.equal(b.fresh, b.total - b.hit);
	const off = new PrefixCache({ enabled: false });
	for (let i = 0; i < 2; i++) assert.equal(off.observe("s", [tail], i).hit, 0);
});
