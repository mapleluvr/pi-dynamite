import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { contextSummary } from "../src/prompt.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, copyFileSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installVocabulary } from "../src/install-tokenizer.mjs";
import { registerTokenizerUI, routeDetails, pauseNotice } from "../src/tokenizer-ui.ts";
import { routePolicy } from "../src/admission.ts";
import { assetFor } from "../src/tokenizer-families.ts";

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "dy-offer-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const events = {},
		commands = {},
		notices = [],
		widgets = [],
		choices = [],
		downloads = [];
	const pi = {
		on: (key, run) => {
			events[key] = run;
		},
		registerCommand: (id, c) => {
			commands[id] = c.handler;
		},
	};
	const route = {
		model: "k3",
		provider: "kimi-coding",
		api: "openai-completions",
		contextWindow: 1048576,
		maxTokens: 1048576,
	};
	const config = { enabled: true };
	const ctx = {
		mode: "tui",
		hasUI: true,
		isIdle: () => true,
		hasPendingMessages: () => false,
		ui: {
			notify: (...a) => notices.push(a),
			setWidget: (_, v) => widgets.push(v),
			theme: { fg: (_, s) => s },
			select: async (title, options) => {
				choices.push([title, options]);
				return options[2];
			},
		},
	};
	function init(
		install = async (...a) => {
			downloads.push(a);
		},
	) {
		return registerTokenizerUI(
			pi,
			dir,
			() => ({ route, config }),
			() => false,
			() => undefined,
			install,
		);
	}
	const command = () => commands["ctx-tokenizer"]("", ctx);
	return { init, ctx, command, events, notices, widgets, choices, downloads, config, route, dir };
}

test("distinguish a provider refusal from an unsent request and recover a legacy pause", () => {
	const p = routePolicy({}, fixtureRoute());
	const refusal = pauseNotice("PROVIDER_LIMIT", "input", p);
	assert.doesNotMatch(refusal,/before sending/);
	assert.match(refusal,/Provider.*\/model/);
	assert.match(pauseNotice("CAPACITY","continuation",p,undefined,["codemode"]), /Saved results: codemode.*\nResume with the current model/);
	function fixtureRoute() {
		return {provider:"p",model:"gpt-4o",api:"openai-responses",contextWindow:272000,maxTokens:128000};
	}
});

test("a pending reasoning pause never points to an unavailable control after a switch to Chat", () => {
	const route = { provider: "relay", model: "gpt-4o", api: "openai-completions", contextWindow: 128000, maxTokens: 4096 };
	const chat = routePolicy({}, route);
	const text = pauseNotice("REASONING", "continuation", chat, undefined, ["read"]);
	assert.doesNotMatch(text, /Signed reasoning|\/dynamite route/);
	assert.match(text, /Saved results: read.*\n.*[Cc]ontinue/);
	const signed = { ...route, api: "openai-responses" };
	const pause = routePolicy({ tokenProfiles: [{ ...signed, trustReasoningOutput: false }] }, signed);
	assert.match(pauseNotice("REASONING", "continuation", pause), /Signed reasoning → Default/);
	assert.match(pauseNotice("REASONING", "continuation", routePolicy({}, signed), "unmatched"), /signature/);
});

test("Passive hint only once per asset, leaves before work, skips non-interactive hosts", async (t) => {
	const f = fixture(t),
		ui = f.init();
	ui.offer({ ...f.ctx, mode: "rpc" });
	assert.equal(f.widgets.length, 0);
	ui.offer(f.ctx);
	ui.offer(f.ctx);
	assert.equal(f.widgets.filter(Boolean).length, 1);
	assert.match(String(f.widgets.at(-1)), /ctx-tokenizer/);
	f.events.before_agent_start({}, f.ctx);
	assert.equal(f.widgets.at(-1), undefined);
	f.route.model = "k3.1-pro";
	ui.offer(f.ctx);
	assert.equal(f.widgets.filter(Boolean).length, 1);
	assert.equal(f.choices.length + f.downloads.length + f.notices.length, 0);
});
test("Hide persists for this asset; explicit action stays available, Esc has no effect", async (t) => {
	const f = fixture(t);
	f.init();
	await f.command();
	assert.match(f.choices[0][0], /huggingface.co/);
	assert.match(f.choices[0][0], /2.8 MB/);
	assert.match(f.choices[0][0], /Kimi K3 License/);
	f.init().offer(f.ctx);
	assert.equal(f.widgets.filter(Boolean).length, 0);
	f.ctx.ui.select = async () => undefined;
	await f.command();
	assert.equal(f.downloads.length, 0);
	f.ctx.ui.select = async (_, o) => o[0];
	await f.command();
	assert.equal(f.downloads.length, 1);
	assert.doesNotMatch(JSON.stringify(f.notices), /counts are active/);
});
test("Only the confirmed, still active family may download; changing the profile cancels", async (t) => {
	const f = fixture(t);
	f.init();
	f.ctx.ui.select = async (_, o) => {
		f.route.model = "k3.1-pro";
		return o[0];
	};
	await f.command();
	assert.equal(f.downloads.length, 0);
	f.config.tokenProfiles = [{ ...f.route, encoding: "estimate" }];
	await f.command();
	assert.equal(f.downloads.length, 0);
	assert.match(JSON.stringify(f.notices), /estimate/i);
});
test("Never offer a download in a Worker or over a damaged asset", async (t) => {
	const f = fixture(t);
	registerTokenizerUI(
		{
			on: (key, run) => {
				f.events[key] = run;
			},
			registerCommand: () => {},
		},
		f.dir,
		() => f,
		() => true,
		() => false,
	).offer(f.ctx);
	assert.equal(f.widgets.length, 0);
	const ui = f.init(),
		dir = join(f.dir, "dynamite", "tokenizers");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, assetFor("kimi_k3").sha256 + ".model");
	writeFileSync(file, "keep me");
	ui.offer(f.ctx);
	await f.command();
	assert.equal(f.widgets.length + f.choices.length + f.downloads.length, 0);
	assert.match(JSON.stringify(f.notices), /Verification failed/);
	assert.equal(readFileSync(file, "utf8"), "keep me");
});
test("A failed transfer cleans up the progress row without exposing internal URLs", async (t) => {
	const f = fixture(t);
	f.init(async () => {
		throw Error("https://private.invalid/secret");
	});
	f.ctx.ui.select = async (_, o) => o[0];
	await f.command();
	assert.equal(f.widgets.at(-1), undefined);
	assert.doesNotMatch(JSON.stringify(f.notices), /secret/);
	assert.match(JSON.stringify(f.notices), /ctx-tokenizer/);
});
test("Pause keeps tool effects, distinguishes an actionable offer from general sizing", (t) => {
	const { config, route, dir } = fixture(t),
		p = routePolicy(config, route, dir);
	const note = pauseNotice("ENCODER", "continuation", p, undefined, ["read", "write"]);
	assert.match(note, /read, write/);
	assert.match(note, /ctx-tokenizer/);
	assert.match(note, /ctx-continue/);
	assert.doesNotMatch(pauseNotice("ENCODER", "input", undefined), /ctx-tokenizer/);
	assert.doesNotMatch(pauseNotice("MEDIA", "continuation", p), /ctx-tokenizer/);
});

test("An encoder stop distinguishes a target from a hard input limit without claiming measured usage", (t) => {
	const { config, route, dir } = fixture(t);
	const policy = routePolicy(config, route, dir);
	for (const boundary of ["target", "input limit"]) {
		const note = pauseNotice("ENCODER", "input", policy, undefined, [], { total: 9265, limit: 6699, boundary });
		assert.ok(note.includes("Byte estimate 9,265 · " + boundary + " 6,699"), note);
		assert(note.includes("/ctx-tokenizer"));
		assert(
			note.split("\n").every((line) => line.length <= 48),
			note,
		);
	}
});
test("No download or success notification for a closed Session", async (t) => {
	const f = fixture(t);
	f.init(async (_, asset, { signal }) => {
		f.events.session_shutdown({}, f.ctx);
		assert.equal(signal.aborted, true);
	});
	f.ctx.ui.select = async (_, options) => options[0];
	await f.command();
	assert.equal(f.notices.length, 0);
	assert.equal(f.widgets.at(-1), undefined);
});

test("Quick summary shows work first and leaves raw storage paths for --full", () => {
	const status = {
		blocks: { count: 2, throughStep: 31 },
		queue: { count: 5, tokens: 4192, ready: 5, waiting: {} },
		changes: { blocks: 0, pairs: 0 },
		meter: { text: "Estimate" },
		compression: "idle",
	};
	const settings = { enabled: true, autoCompress: false, threshold: { mode: "tokens", tokens: 200000 } };
	const t = contextSummary(status, settings);
	assert.match(t, /no usage yet/i);
	assert.match(t, /200,000/);
	assert.match(t, /4,192/);
	assert.match(t, /2 blocks/);
	assert.match(t, /ctx-info --full/);
	assert.ok(!t.includes("undefined"));
	assert.ok(
		t.split("\n").every((line) => line.length <= 50),
		t,
	);
});
test("Offline installer can execute under node_modules on Node without a TS loader", (t) => {
	const { dir } = fixture(t);
	const root = join(dir, "node_modules", "pi-dynamite");
	for (const file of [
		"scripts/install-tokenizer.mjs",
		"src/install-tokenizer.mjs",
		"src/tokenizer-assets.json",
	]) {
		mkdirSync(join(root, file, ".."), { recursive: true });
		copyFileSync(join(import.meta.dirname, "..", file), join(root, file));
	}
	const local = join(dir, "source");
	writeFileSync(local, "bad");
	assert.throws(
		() =>
			execFileSync(process.execPath, [join(root, "scripts", "install-tokenizer.mjs"), "kimi_k3", local], {
				env: { ...process.env, PI_CODING_AGENT_DIR: dir },
				stdio: "pipe",
			}),
		(e) => /checksum mismatch/.test(e.stderr.toString()),
	);
});
test("Detailed preflight separates actions and accounting", (t) => {
	const { config, route, dir } = fixture(t);
	const text = routeDetails(route, routePolicy(config, route, dir));
	assert.match(text, /ctx-tokenizer/);
	assert.match(text, /Calibration.*Adaptive/);
	assert.ok(
		text.split("\n").every((line) => line.length <= 65),
		text,
	);
});
test("Install verifies before publish and never replaces pre-existing bytes", async (t) => {
	const { dir } = fixture(t),
		data = Buffer.from("test"),
		sha256 = createHash("sha256").update(data).digest("hex");
	const asset = { ...assetFor("kimi_k3"), size: data.length, sha256 };
	const dest = join(dir, sha256 + ".model");
	await assert.rejects(installVocabulary(dir, asset, { fetch: async () => new Response("oops") }), /checksum/);
	assert.equal(existsSync(dest), false);
	await Promise.all([1, 2].map(() => installVocabulary(dir, asset, { fetch: async () => new Response(data) })));
	assert.deepEqual(readFileSync(dest), data);
	writeFileSync(dest, "xxxxxxxx");
	await assert.rejects(installVocabulary(dir, asset, { fetch: () => assert.fail() }), /checksum/);
	assert.equal(readFileSync(dest, "utf8"), "xxxxxxxx");
});
