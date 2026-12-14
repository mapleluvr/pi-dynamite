import { createServer } from "node:http";
import { listenHttp } from "../helpers/listen-http.mjs";
import { PrefixCache } from "./cache.mjs";
function respond(res, n, call, t) {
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
		output_tokens: 64,
		total_tokens: t.total + 64,
	};
	const emit = (type, fields) =>
		res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n");
	emit("response.created", { response: { id, status: "in_progress", output: [] } });
	emit("response.output_item.added", {
		item: call
			? { ...item, arguments: "", status: "in_progress" }
			: { ...item, content: [], status: "in_progress" },
		output_index: 0,
	});
	emit("response.output_item.done", { item, output_index: 0 });
	emit("response.completed", {
		response: { id, object: "response", status: "completed", output: [item], usage },
	});
	res.end();
}
function chat(res, n, call, t) {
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
export async function start({ actions, observe, cacheOptions }) {
	const cache = new PrefixCache(cacheOptions),
		rows = [];
	let failure;
	const server = createServer(async (req, res) => {
		try {
			let data = "";
			req.setEncoding("utf8");
			for await (const x of req) {
				data += x;
				if (data.length > 8e6) throw Error("oversize fixture");
			}
			const body = JSON.parse(data),
				n = rows.length + 1;
			if (n > actions.length + 1 || !body.stream) throw Error("unexpected request");
			const t = cache.request(req.url, body, "local", n);
			rows.push({ n, ...t, ...observe(body) });
			res.writeHead(200, { "content-type": "text/event-stream" });
			const send = req.url === "/v1/responses" ? respond : chat;
			send(res, n, actions[n - 1], t);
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
