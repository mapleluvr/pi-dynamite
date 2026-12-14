import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { normalizeConfig } from "../src/config.ts";
import { missingTools, registerWorkers, workerWarning } from "../src/workers.ts";

test("Gemini nested declarations are necessary alongside child grants",()=>{
 const payload={config:{tools:[{functionDeclarations:names.map(name=>({name}))}]}};
 assert.deepEqual(missingTools(names,payload),[]);
 assert.deepEqual(missingTools(names.slice(1),payload),["ctx_reduce"]);
});
const entry = resolve(import.meta.dirname, "../index.ts");
const names = ["ctx_reduce", "ctx_compress", "ctx_search", "ctx_expand"];
const payload = { tools: names.map((name) => ({ name, type: "function" })) };
const source = (name, path = entry) => ({ name, sourceInfo: { path } });
const marker = source("contact_supervisor", "<inline:pi-subagents:prompt-runtime>");
const host = source("subagent", entry);
function setup({
	worker = false,
	active = names,
	all = names.map((name) => source(name)),
	enabled = true,
	sessionFile = "file",
	register,
} = {}) {
	const warnings = [],
		events = [],
		hooks = {};
	const ctx = {
		mode: "print",
		sessionManager: {
			getSessionId: () => "sid",
			getSessionFile: () => sessionFile,
			getHeader: () => ({ parentSession: "also-set-by-ordinary-fork" }),
		},
	};
	const pi = {
		on: (name, handler) => (hooks[name] = handler),
		events: { emit: (event, data) => events.push([event, data.id]) },
		getAllTools: () => (worker ? [...all, marker] : all),
		getActiveTools: () => active,
	};
	const bridge = registerWorkers(
		pi,
		entry,
		() => ({ enabled }),
		(_, msg) => warnings.push(msg),
		register,
	);
	return {
		ctx,
		events,
		pi,
		bridge,
		hooks,
		warnings,
		start: () => hooks.session_start({}, ctx),
		begin() {
			const sections = {};
			hooks.before_agent_start({ systemPromptOptions: { sections } }, ctx);
			return sections.dynamite;
		},
	};
}

test("worker policy honors an explicit opt-out and treats typos conservatively", () => {
	assert.equal(normalizeConfig({ workerPolicy: "inherit" }).config.workerPolicy, "inherit");
	assert.equal(normalizeConfig({ workerPolicy: "manual" }).config.workerPolicy, "manual");
	const typo = normalizeConfig({ workerPolicy: "never" });
	assert(typo.warnings.length);
	assert.equal(typo.config.workerPolicy, "manual");
});
test("both declarations and the local allowlist matter, including a fork with parent declarations", () => {
	assert.deepEqual(missingTools(names, payload), []);
	assert.deepEqual(missingTools(names.slice(1), payload), ["ctx_reduce"]);
	assert.deepEqual(
		missingTools(names, { tools: names.slice(0, -1).map((name) => ({ type: "function", function: { name } })) }),
		["ctx_expand"],
	);
	assert.deepEqual(missingTools(names, {}), names);
});
test("a normal print-mode fork is not a worker; role markers never confer a tool", async () => {
	const ordinary = setup();
	await ordinary.start();
	assert.equal(ordinary.begin(), undefined);
	const active = setup({ worker: true });
	await active.start();
	assert.match(active.begin(), /ctx_reduce/);
	active.bridge.admitted(payload);
	assert.deepEqual(active.events, [["subagent:acknowledge-extension", "pi-dynamite:active"]]);
	const limited = setup({ worker: true, active: ["read"] });
	await limited.start();
	assert.equal(limited.begin(), undefined);
	limited.bridge.admitted(payload);
	assert.match(limited.events[0][1], /^pi-dynamite:limited:ctx_reduce/);
	const other = setup({
		worker: true,
		all: [source("ctx_reduce", "<inline:other>"), ...names.slice(1).map((n) => source(n))],
	});
	await other.start();
	assert.equal(other.begin(), undefined);
	other.bridge.admitted(payload);
	assert.equal(other.events[0][1], "pi-dynamite:limited:ctx_reduce");
});
test("in-memory worker reports volatile state, disabled workers have no active prompt", async () => {
	const a = setup({ worker: true, sessionFile: null });
	await a.start();
	a.begin();
	a.bridge.admitted(payload);
	assert(a.events.some(([, id]) => id === "pi-dynamite:volatile"));
	const b = setup({ worker: true, enabled: false });
	await b.start();
	assert.equal(b.begin(), undefined);
});
test("a lost acknowledgement cannot turn an admitted request into a stop", async () => {
	const a = setup({ worker: true });
	await a.start();
	a.begin();
	a.pi.events.emit = () => {
		throw Error("receiver is gone");
	};
	assert.doesNotThrow(() => a.bridge.admitted(payload));
	assert.doesNotThrow(() => a.bridge.blocked());
});
test("late import after shutdown cannot acquire a registration; repeated shutdown disposes once", async () => {
	const acquired = [],
		disposed = [];
	const a = setup({
		all: [host, ...names.map((name) => source(name))],
		register: async () => (input) => {
			acquired.push(input);
			return {
				dispose() {
					disposed.push(input.sessionId);
				},
			};
		},
	});
	const late = a.start();
	a.hooks.session_shutdown();
	await late;
	assert.deepEqual(acquired, []);
	await a.start();
	assert.equal(acquired.length, 1);
	assert.equal(acquired[0].extensions[0].id, "pi-dynamite");
	a.hooks.session_shutdown();
	a.hooks.session_shutdown();
	assert.deepEqual(disposed, ["sid"]);
});
test("occupied required-extension slot stays with its owner and is diagnosed", async () => {
	const a = setup({
		all: [host, ...names.map((name) => source(name))],
		register: async () => () => {
			throw Error("already registered");
		},
	});
	await a.start();
	assert.match(a.bridge.status(), /already registered/);
	assert.equal(a.warnings.length, 1);
});
test("child limitations reach the dispatcher without parsing agent text or assuming admission proves success", () => {
	const rows = (ids) => ({
		results: [{ runtimeAcknowledgedExtensions: { version: 1, source: "child-runtime", ids } }],
	});
	assert.equal(workerWarning(rows(["pi-dynamite:active"])), undefined);
	assert.equal(workerWarning({ text: "pi-dynamite:blocked" }), undefined);
	assert.match(workerWarning(rows(["pi-dynamite:limited:ctx_expand+ctx_search"])), /ctx_expand/);
	assert.match(workerWarning(rows(["pi-dynamite:active", "pi-dynamite:blocked"])), /blocked/);
	assert.equal(workerWarning(rows(["pi-dynamite:limited:agent-content"])), undefined);
	assert.match(workerWarning({ workflowChildren: {}, results: [{}] }), /unconfirmed/);
	assert.match(
		workerWarning({ results: [{ launchResolvedExtensions: { required: ["pi-dynamite"] } }] }),
		/unconfirmed/,
	);
	assert.match(
		workerWarning({
			results: [...rows(["pi-dynamite:active"]).results, ...rows(["pi-dynamite:limited:ctx_search"]).results],
		}),
		/Worker 2 limits: ctx_search/,
	);
});

test("a failed call without details stays unconfirmed; leave structured and nested receipts intact", async () => {
	const a = setup({
		all: [host, ...names.map((name) => source(name))],
		register: async () => () => ({ dispose() {} }),
	});
	await a.start();
	const event = {
		toolName: "subagent",
		input: { agent: "worker" },
		isError: true,
		content: [{ type: "text", text: "Task failed" }],
	};
	const notify = (overrides) => a.hooks.tool_result({ ...event, ...overrides }, a.ctx);
	assert.match(notify({}).content[0].text, /unconfirmed/);
	assert.equal(notify({ structuredContent: { ok: false } }), undefined);
	assert.equal(notify({ parentToolCallId: "nested" }), undefined);
	assert.equal(notify({ input: { action: "list" } }), undefined);
	assert.equal(notify({ toolName: "read" }), undefined);
	a.hooks.session_shutdown();
	assert.equal(notify({}), undefined);
});
