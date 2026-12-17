import { createServer } from "node:http";
import * as zlib from "node:zlib";
import { listenHttp } from "../helpers/listen-http.mjs";
import { PrefixCache } from "./cache.mjs";
export function respond(res, n, call, t, encrypted) {
	const id = "resp_" + n;
	const item = call
		? {
				type: "function_call",
				id: "fc_" + n,
				call_id: "call_" + n,
				name: call[0],
				arguments: JSON.stringify(call[1]),
				status: "completed",
			}
		: {
				type: "message",
				id: "msg_" + n,
				role: "assistant",
				content: [{ type: "output_text", text: "OK", annotations: [] }],
				status: "completed",
			};
	const usage = {
		input_tokens: t.total,
		input_tokens_details: { cached_tokens: t.hit },
		output_tokens: t.output ?? 64,
		...(t.reasoning === undefined ? {} : { output_tokens_details: { reasoning_tokens: t.reasoning } }),
		total_tokens: t.total + (t.output ?? 64),
	};
	const emit = (type, fields) =>
		res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n");
	emit("response.created", { response: { id, status: "in_progress", output: [] } });
	const reason = encrypted
		? { type: "reasoning", id: "rs_" + n, summary: [], encrypted_content: "opaque-" + n }
		: undefined;
	if (reason) {
		emit("response.output_item.added", { item: reason, output_index: 0 });
		emit("response.output_item.done", { item: reason, output_index: 0 });
	}
	if (reason && call?.truncatedReasoning) {
		emit("response.incomplete", {
			response: { id, object: "response", status: "incomplete", output: [reason],
				incomplete_details: { reason: "max_output_tokens" } },
		});
		res.end();
		return;
	}
	emit("response.output_item.added", {
		item: call
			? { ...item, arguments: "", status: "in_progress" }
			: { ...item, content: [], status: "in_progress" },
		output_index: reason ? 1 : 0,
	});
	emit("response.output_item.done", { item, output_index: reason ? 1 : 0 });
	emit("response.completed", {
		response: { id, object: "response", status: "completed", output: reason ? [reason, item] : [item], usage,
			input_transformations: t.transformations },
	});
	res.end();
}
export function chat(res, n, call, t) {
	const delta = call
		? {
				tool_calls: [
					{
						index: 0,
						id: "call_" + n,
						type: "function",
						function: { name: call[0], arguments: JSON.stringify(call[1]) },
					},
				],
			}
		: { content: "OK" };
	const usage = {
		prompt_tokens: t.total,
		prompt_tokens_details: { cached_tokens: t.hit },
		completion_tokens: 64,
		total_tokens: t.total + 64,
	};
	for (const [part, finish_reason] of [
		[{ role: "assistant" }, null],
		[delta, null],
		[{}, call ? "tool_calls" : "stop"],
	]) {
		res.write(
			"data: " +
				JSON.stringify({
					id: "local-" + n,
					object: "chat.completion.chunk",
					model: "probe",
					created: 1,
					choices: [{ index: 0, delta: part, finish_reason }],
					...(finish_reason ? { usage } : {}),
				}) +
				"\n\n",
		);
	}
	res.end("data: [DONE]\n\n");
}
// Local, single-run server. Nothing is forwarded. Only numeric measurements and hashes escape.
export async function start({
	actions,
	observe,
	cacheOptions,
	syntheticUsage = false,
	encrypted = false,
	selectAction,
	reply,
}) {
	const cache = new PrefixCache(cacheOptions),
		rows = [];
	let failure;
	const server = createServer(async (req, res) => {
		try {
			const chunks = [];
			let length = 0;
			for await (const x of req) {
				length += x.length;
				if (length > 8e6) throw Error("oversize fixture");
				chunks.push(x);
			}
			const raw = Buffer.concat(chunks);
			const data =
				req.headers["content-encoding"] === "zstd" ? zlib.zstdDecompressSync(raw, { maxOutputLength: 8e6 }) : raw;
			const body = JSON.parse(data.toString("utf8")),
				n = rows.length + 1;
			if (n > actions.length + 1 || (!reply && !body.stream)) throw Error("unexpected request");
			const t = typeof syntheticUsage === "function" ? syntheticUsage(n)
				: syntheticUsage ? { total: 1200, hit: 0 } : cache.request(req.url, body, "local", n);
			rows.push({ n, ...t, ...observe(body) });
			const action = selectAction ? await selectAction(body, n) : actions[n - 1];
			if (action?.httpError) {
				res.writeHead(action.status ?? 400, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: action.httpError }));
				return;
			}
			if (action instanceof Error) {
				res.writeHead(503);
				res.end("local fixture unavailable");
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			const send = reply ?? (req.url === "/v1/responses" ? respond : chat);
			send(res, n, action, t, encrypted);
		} catch (e) {
			failure = e;
			res.writeHead(400);
			res.end("invalid test request");
		}
	});
	await listenHttp(server);
	return {
		rows,
		url: "http://127.0.0.1:" + server.address().port + "/v1",
		check() {
			if (failure) throw failure;
		},
		stop() {
			server.closeAllConnections();
			server.close();
		},
	};
}
