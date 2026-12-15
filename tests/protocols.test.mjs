import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture-session.mjs";
import { writeConfig } from "../src/config.ts";
import { MARKER, routePolicy } from "../src/admission.ts";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
const chat = "openai-completions",
	responses = "openai-responses",
	codex = "openai-codex-responses",
	claude = "anthropic-messages",
	google = "google-generative-ai";
const apis = [responses, chat, codex, claude, google];
const image = { type: "image", mimeType: "image/png", data: "QUJD" };
const text = (text) => ({ type: "text", text });
const fakeKey =
	"local." +
	Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "mock" } })).toString(
		"base64url",
	) +
	".fixture";
const model = (api, id) => ({
	api,
	provider: api === codex ? "openai-codex" : api === google ? "google" : api === claude ? "anthropic" : "openai",
	model: id ?? (api === google ? "gemini-3-pro" : "test"),
	baseUrl: "http://127.0.0.1:1",
	contextWindow: 32768,
	maxTokens: 2048,
});
async function build(route, messages, compat = {}) {
	const { stream } = await import("@earendil-works/pi-ai/api/" + route.api);
	let payload;
	const result = await stream(
		{ ...route, id: route.model, input: ["text", "image"], reasoning: true, compat },
		{ messages: [{ role: "system", content: [text("RULE_572")], timestamp: 0 }, ...convertToLlm(messages)] },
		{
			transport: "sse",
			...(compat.supportsMidConvoEffort ? { reasoningEffort: "high", effort: "high" } : {}),
			apiKey: fakeKey,
			maxRetries: 0,
			fetch() {
				throw Error("must not use network");
			},
			onPayload(body) {
				payload = body;
				throw Error("local capture");
			},
		},
	).result();
	assert(payload, result.errorMessage);
	return payload;
}
const history = (p) => p.messages ?? p.input ?? p.contents;
function run(t, api, id) {
	const f = fixture(),
		route = model(api, id);
	t.after(() => f.rt.shutdown());
	f.host.feedbackModel = route;
	const config = (target = 5400, hard = 29000) =>
		writeConfig(f.agentDir, {
			...f.cfg,
			threshold: { mode: "tokens", tokens: target },
			tokenProfiles: [
				{
					...route,
					encoding: "o200k_base",
					trustReasoningOutput: true,
					hardInputTokens: hard,
					imageReserveTokens: 512,
				},
			],
		});
	config();
	f.add("user", "TASK_572");
	const append = (n, { same = false, img = false, orphan = false, collision = false, reverse = true } = {}) => {
		const origin = same ? route : model(api === chat ? responses : chat, "previous");
		const key = "call:" + n + "." + (api === chat ? "a".repeat(55) : "origin");
		const calls = [0, 1].map((i) => ({
			type: "toolCall",
			name: "read",
			id: same
				? "id_" + n + "_" + i
				: collision
					? "clash" + (i ? ":" : ".") + "1"
					: key + i + (api === chat ? "|fc_" + i : ""),
			arguments: { path: "path" + n + "-" + i },
		}));
		f.add("assistant", "", {
			...origin,
			usage: { output: 80 },
			stopReason: "toolUse",
			content: [
				...(!same ? [{ type: "thinking", thinking: "PRIVATE_FOREIGN", thinkingSignature: "opaque" }] : []),
				{ ...text("step-" + n), ...(!same ? { textSignature: "foreign-sig" } : {}) },
				...calls,
			],
		});
		for (const i of reverse ? [1, 0] : [0, 1])
			if (!orphan || i === 0)
				f.add("toolResult", "", {
					content: [text("EVIDENCE_" + n + "_" + i + " hi".repeat(650)), ...(i === 0 && img ? [image] : [])],
					toolName: "read",
					toolCallId: calls[i].id,
					isError: false,
				});
	};
	const wire = (compat) => build(route, f.project(), compat);
	const send = (body) => {
		const v = f.rt.admit(f.host, body, route);
		f.rt.requestFinished(true);
		return v;
	};
	return { f, route, wire, send, append, config };
}
for (const api of apis) {
	test(api + ": reduced parallel calls reach the SDK without invented assistant prose", async (t) => {
		const { f, append, wire, send } = run(t, api);
		append(0, { same: true });
		append(1, { same: true });
		f.add("user", "more");
		f.add("assistant", "done");
		const before = structuredClone(f.entries);
		f.rt.reduce([2, 3].map(ordinal => ({ kind: "message", ordinal })), "model", f.host);
		assert(f.rt.flush(f.host).ok);
		const sent = history(send(await wire()));
		const s = JSON.stringify(sent);
		assert(!s.includes("[#2 omitted]") && !s.includes("step-0"));
		assert(s.includes("[#3 omitted] [call #2/2]") && s.includes("[#4] [call #2/1]"));
		assert(s.includes("path0-0") && s.includes("path0-1") && s.includes("step-1"));
		assert(!s.includes("EVIDENCE_0_1") && s.includes("EVIDENCE_0_0"));
		assert.deepEqual(f.entries, before);
		f.reset();
		assert.deepEqual(history(send(await wire())), sent);
		assert.match(f.rt.reader(f.host).expand({ tag: 2, tokenLimit: 512 }).text, /step-0/);
	});

	test(api + ": result addresses survive SDK conversion without an assistant marker", async (t) => {
		const { f, route, append, wire, send } = run(t, api);
		append(0, { same: true });
		const source = f.entries[1].message;
		source.content = source.content.filter((part) => part.type === "toolCall");
		const sig = (phase) => JSON.stringify({ v: 1, id: "msg_" + phase, phase });
		const final = { ...text("Finished\n\n[#99]"), textSignature: sig("final_answer") };
		const progress = { ...text("Progress"), textSignature: sig("commentary") };
		f.add("assistant", "", { ...route, stopReason: "stop", content: [progress, final] });
		f.add("user", "continue");
		const before = structuredClone(f.entries);
		const body = await wire();
		const output = JSON.stringify(history(send(body)));
		assert(output.includes("[#3] [call #2/2]"));
		assert(output.includes("[#4] [call #2/1]"));
		assert(!output.includes("[#2] ") && !output.includes("[#99]"));
		assert(output.includes("Progress") && output.includes("Finished") && output.includes("[#5]"));
		if (api === responses || api === codex) {
			const items = body.input.filter((x) => x.role === "assistant");
			assert.deepEqual(
				items.map((x) => [x.phase, x.content[0].text]),
				[["commentary", "Progress"], ["final_answer", "Finished\n\n[#5]"]],
			);
		}
		assert.deepEqual(f.entries, before);
		f.reset();
		assert.deepEqual(history(await wire()), history(body));
	});
}
for (const api of [...apis, "gemini-2.5-flash"]) {
	test(
		api + ": foreign parallel calls, media, skipped attempts and native re-conversion after cut",
		async (t) => {
			const noId = api === "gemini-2.5-flash";
			const { f, wire, append, send } = run(t, noId ? google : api, noId ? api : undefined);
			for (let n = 0; n < 8; n++) {
				if (n === 3) f.add("bashExecution", "", { excludeFromContext: true, command: "EXCLUDED" });
				if (n === 4) f.add("assistant", "ABORTED", { stopReason: "aborted" });
				append(n, { img: n === 1 || n === 7, reverse: !noId, orphan: n === 2 });
			}
			f.add("custom", "KEEP_HOST", { customType: "host" });
			const before = structuredClone(f.entries);
			const body = await wire();
			assert(!JSON.stringify(body).includes("PRIVATE_FOREIGN"));
			assert.throws(() => send(body), /ctx-takeover/);
			f.rt.authorizeCut(f.host);
			const cut = send(await wire()),
				s = JSON.stringify(cut);
			assert(
				s.includes(MARKER) &&
					s.includes("TASK_572") &&
					s.includes("KEEP_HOST") &&
					s.includes("EVIDENCE_7_0") &&
					!s.includes("EVIDENCE_0_0"),
			);
			assert.equal(s.split(image.data).length, 2);
			assert(f.rt.lastEstimate <= 5400);
			assert.deepEqual(f.entries, before);
			f.reset();
			assert.deepEqual(history(send(await wire())), history(cut));
			assert(f.rt.reader(f.host).expand({ tag: 3, tokenLimit: 512 }).text.includes("EVIDENCE_0_"));
		},
	);
}
for (const api of apis) {
	test(api + ": do not cut a mismatched result or rewrite a changed call", async (t) => {
		const { f, wire, append, send } = run(t, api);
		for (let i = 0; i < 7; i++) append(i);
		const payload = await wire(),
			rows = history(payload);
		const replace = (x) => (x === "path0-0" ? "wrong-path" : x);
		const altered = {
			...payload,
			[payload.messages ? "messages" : payload.input ? "input" : "contents"]: JSON.parse(
				JSON.stringify(rows),
				(_, x) => (typeof x === "string" ? replace(x).replace("path0-0", "wrong-path") : x),
			),
		};
		f.rt.authorizeCut(f.host);
		assert.throws(() => send(altered), /mapping|call|argument/i);
		const bad = JSON.parse(JSON.stringify(payload).replace("EVIDENCE_0_1", "EVIDENCE_0_0"));
		f.rt.authorizeCut(f.host);
		assert.throws(() => send(bad), /mapping|result|receipt/i);
		assert.equal(f.rt.lastEstimate, undefined);
	});
}
for (const api of [claude, google, responses, codex]) {
	test(api + ": stop colliding normalized IDs even below target", async (t) => {
		const { append, send, wire } = run(t, api);
		append(0, { collision: true });
		const awaited = await wire();
		assert.throws(() => send(awaited), /call|ambiguous/i);
	});
}
test("Gemini without IDs rejects ambiguous same-name reversed receipts", async (t) => {
	const { append, send, wire } = run(t, google, "gemini-2.5-flash");
	append(0);
	const b = await wire();
	assert.throws(() => send(b), /order|ambiguous/i);
});
for (const api of [codex, responses]) {
	test(
		api + ": native reasoning or text after the call belongs to the same reply; a user interruption does not",
		async (t) => {
			const { f, append, send, wire } = run(t, api);
			for (let n = 0; n < 6; n++) {
				append(n, { same: true });
				f.entries
					.at(-3)
					.message.content.push(
						{
							type: "thinking",
							thinking: "",
							thinkingSignature: JSON.stringify({
								type: "reasoning",
								id: "rs_" + n,
								summary: [],
								encrypted_content: "native_" + n,
							}),
						},
						text("trailer"),
					);
			}
			const b = await wire();
			const changed = structuredClone(b);
			changed.input.splice(changed.input.findIndex((m) => m.type === "function_call") + 1, 0, {
				role: "user",
				content: "INTRUDER",
			});
			f.rt.authorizeCut(f.host);
			assert.throws(() => send(changed), /Interrupted|mapping/i);
			f.rt.authorizeCut(f.host);
			const result = send(b);
			f.reset();
			assert.deepEqual(history(send(await wire())), history(result));
		},
	);
}
for (const api of [claude, google]) {
	test(
		api + ": opaque allowances are bound to the issuing block, per assistant, and cannot justify automatic cuts",
		async (t) => {
			const { f, append, wire, send, config } = run(t, api);
			append(1, { same: true });
			const msg = f.entries.at(-3).message;
			const sig = "QUJD".repeat(5000);
			if (api === google) msg.content.at(-1).thoughtSignature = sig;
			else msg.content.unshift({ type: "thinking", thinking: "", redacted: true, thinkingSignature: sig });
			const b = await wire();
			send(b);
			const size = f.rt.lastEstimate;
			assert(size < 2600);
			config(1400, size - 1);
			const limited = await wire();
			assert.throws(
				() => send(limited),
				(e) => e.code === "CAPACITY",
			);
			config();
			const changed = JSON.parse(JSON.stringify(await wire()).replace(sig, "RkFLRQ=="));
			assert.throws(
				() => send(changed),
				(e) => e.code === "REASONING",
			);
			if (api === google) {
				const swapped = await wire();
				const parts = swapped.contents.find((m) => m.role === "model").parts;
				const from = parts.find((p) => p.thoughtSignature),
					target = parts.find((p) => p.functionCall && !p.thoughtSignature);
				target.thoughtSignature = from.thoughtSignature;
				delete from.thoughtSignature;
				assert.throws(
					() => send(swapped),
					(e) => e.code === "REASONING",
				);
			}
		},
	);
}
for (const [label, part] of [
	[
		"visible summary with an empty encrypted field",
		{ encrypted_content: "", summary: [{ type: "summary_text", text: "visible ".repeat(300) }] },
	],
	["reasoning_text", { summary: [], content: [{ type: "reasoning_text", text: "visible ".repeat(300) }] }],
]) {
	test("Responses counts " + label + " as text without a trusted output allowance", async (t) => {
		const { f, route, send, append, wire } = run(t, responses);
		writeConfig(f.agentDir, {
			...f.cfg,
			tokenProfiles: [{ ...route, encoding: "o200k_base", trustReasoningOutput: false }],
		});
		append(1, { same: true });
		f.entries
			.at(-3)
			.message.content.unshift({
				type: "thinking",
				thinking: "",
				thinkingSignature: JSON.stringify({ type: "reasoning", id: "rs_specimen", ...part }),
			});
		const b = await wire();
		send(b);
		const full = f.rt.lastEstimate;
		const reduced = JSON.parse(JSON.stringify(await wire()).replace("visible ".repeat(300), "visible"));
		send(reduced);
		assert(full - f.rt.lastEstimate >= 290);
		const changed = await wire();
		changed.input.find((m) => m.type === "reasoning").encrypted_content = "different";
		assert.throws(
			() => send(changed),
			(e) => e.code === "REASONING",
		);
	});
}
for (const api of [claude, responses, codex]) {
	test(api + ": changing historical effort and a cut cannot leave stale overrides", async (t) => {
		const { f, append, wire, send } = run(t, api);
		for (let i = 0; i < 9; i++) {
			append(i, { same: true });
			f.entries.at(-3).message.providerThinkingLevel = i < 4 ? "low" : i % 2 ? "high" : "medium";
		}
		const make = () => wire({ supportsMidConvoEffort: true });
		const before = await make();
		assert(JSON.stringify(before).includes('"effort":"low"'));
		f.rt.authorizeCut(f.host);
		const cut = send(before);
		f.reset();
		const next = send(await make());
		assert.equal(cut.reasoning?.effort, next.reasoning?.effort);
		assert.deepEqual(history(cut), history(next));
	});
}
test("one signed Anthropic reply with many blocks is reserved once", async (t) => {
	const { f, append, wire, send } = run(t, claude);
	append(1, { same: true });
	const msg = f.entries.at(-3).message;
	const sig = (i) => ({ type: "thinking", thinking: "", redacted: true, thinkingSignature: "opaque-" + i });
	msg.usage.output = 220;
	msg.content.unshift(sig(1));
	send(await wire());
	const size = f.rt.lastEstimate;
	msg.content.unshift(sig(2));
	send(await wire());
	assert.equal(f.rt.lastEstimate, size);
});
test("an unidentified tool and a user task mixed into a tool carrier refuse the cut", async (t) => {
	for (const api of [chat, claude, google]) {
		const { f, append, wire, send } = run(t, api);
		for (let i = 0; i < 7; i++) append(i);
		const payload = await wire(),
			rows = history(payload);
		if (api === chat) delete rows.find((m) => m.tool_calls)?.tool_calls[0].function;
		else if (api === claude)
			rows.find((m) => m.content?.[0]?.type === "tool_result").content.push(text("new work"));
		else rows.find((m) => m.parts[0].functionResponse).parts.push({ text: "new work" });
		f.rt.authorizeCut(f.host);
		assert.throws(
			() => send(payload),
			(e) => e.code === "MAPPING",
		);
	}
});
test("signed empty Gemini text and Anthropic error images keep their original turn", async (t) => {
	for (const api of [google, claude]) {
		const { f, route, append, send, wire } = run(t, api);
		for (let i = 0; i < 7; i++) {
			if (api === google)
				f.add("assistant", "", {
					...route,
					usage: { output: 18 },
					content: [{ type: "text", text: "", textSignature: "QUJD" }],
				});
			append(i, { same: true, img: true });
			f.entries.at(-1).message.isError = true;
		}
		f.rt.authorizeCut(f.host);
		const outgoing = send(await wire());
		f.reset();
		assert.deepEqual(history(send(await wire())), history(outgoing));
	}
});
test("media cannot hide an appended instruction in a result being removed", async (t) => {
	for (const api of apis) {
		const { f, append, send, wire } = run(t, api);
		for (let n = 0; n < 7; n++) append(n, { img: true });
		const payload = JSON.parse(JSON.stringify(await wire()), (_, x) =>
			typeof x === "string" && x.includes("EVIDENCE_0_0") ? "new task " + x : x,
		);
		f.rt.authorizeCut(f.host);
		assert.throws(
			() => send(payload),
			(e) => e.code === "MAPPING",
			api,
		);
	}
});
test("replacing old user text at the wire boundary prevents a cut", async (t) => {
	const { f, append, send, wire } = run(t, google);
	for (let i = 0; i < 6; i++) append(i);
	f.add("user", "CURRENT TASK");
	const payload = await wire();
	payload.contents[0].parts = [{ text: "NEW TASK" }];
	f.rt.authorizeCut(f.host);
	assert.throws(
		() => send(payload),
		(e) => e.code === "MAPPING",
	);
});
test("supported APIs reserve locally on both native and custom endpoints independently of calibration", () => {
	for (const [api, baseUrl] of [
		[claude, "https://api.anthropic.com"],
		[codex, "https://chatgpt.com/backend-api"],
		[google, "https://generativelanguage.googleapis.com/v1beta"],
	]) {
		const r = { ...model(api), baseUrl };
		for (const route of [r, { ...r, baseUrl: baseUrl + ".invalid" }, { ...r, provider: "relay" }]) {
			const p = routePolicy({}, route);
			assert.equal(p.images, 8192);
			assert.equal(p.output, true);
			assert.ok(!("billing" in p));
		}
	}
});
test("new APIs include system and nested tool definitions, output cap, no remote references", async (t) => {
	for (const api of [google, claude, codex]) {
		const { f, wire, send, config } = run(t, api);
		config(5000, 8000);
		const b = await wire();
		const key = api === google ? "config" : api === claude ? "system" : "instructions";
		const extra = " huge".repeat(10000);
		assert.throws(
			() => send({ ...b, [key]: api === google ? { ...b.config, systemInstruction: extra } : extra }),
			/mandatory|capacity|tail/i,
		);
		assert.throws(
			() =>
				send({
					...b,
					...(api === google
						? { config: { ...b.config, cachedContent: "remote" } }
						: api === claude
							? { thread: { id: "remote" } }
							: { previous_response_id: "remote" }),
				}),
			(e) => e.code === "HISTORY",
		);
		if (api === google) {
			const full = { ...b, config: { ...b.config, maxOutputTokens: 32768 } };
			assert.deepEqual(send(full), full);
		}
	}
});
