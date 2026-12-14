import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture-session.mjs";
import { digest } from "../src/journal.ts";

test("a transport observation invalidates a pause even after /tree; unknown outcome cannot become a retry", (t) => {
	const f = fixture();
	t.after(() => f.rt.shutdown());
	f.add("user", "only once");
	const hold = {
		type: "pause",
		id: "one",
		atHostEntryId: f.host.leafId(),
		timestamp: "now",
		fingerprint: digest(f.entries),
		phase: "input",
		code: "WINDOW",
	};
	f.rt.recordPause(f.host, hold);
	f.reset();
	assert.equal(f.rt.lastTransport(f.host).id, "one");
	f.add("user", "a descendant");
	f.project();
	f.rt.requestPrepared(f.host);
	f.reset();
	assert.equal(f.rt.lastTransport(f.host).outcome, "prepared");
	f.entries.pop();
	assert.equal(f.rt.lastTransport(f.host).outcome, "prepared");
	f.project();
	f.rt.requestPrepared(f.host);
	f.rt.requestFinished(false);
	f.reset();
	assert.equal(f.rt.lastTransport(f.host).outcome, "unknown");
});
