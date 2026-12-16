// No credentials or external endpoints. Pi parses the fixture claim before
// invoking its Codex HTTP transport; the test process only permits loopback.
import { respond } from "./provider.mjs";

const signature = "Zml4dHVyZQ==";
function google(res, n, action, usage) {
	const prompt = usage?.googleInput ?? 1200;
	const part = action
		? { functionCall: { id: "call_" + n, name: action[0], args: action[1] }, thoughtSignature: signature }
		: { text: "done" };
	const chunk = {
		candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }],
		usageMetadata: {
			promptTokenCount: prompt,
			candidatesTokenCount: 50,
			thoughtsTokenCount: 14,
			totalTokenCount: prompt + 64,
		},
	};
	res.end("data: " + JSON.stringify(chunk) + "\n\n");
}
function anthropic(res, n, action, sample) {
	const emit = (type, data = {}) =>
		res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
	const usage = { input_tokens: sample?.total ?? 1200, output_tokens: 64 };
	emit("message_start", {
		message: { id: "msg_" + n, type: "message", role: "assistant", model: "claude-local", content: [], usage },
	});
	const block = (index, content_block, delta) => {
		emit("content_block_start", { index, content_block });
		if (delta) emit("content_block_delta", { index, delta });
		emit("content_block_stop", { index });
	};
	block(0, { type: "redacted_thinking", data: signature });
	if (action)
		block(
			1,
			{ type: "tool_use", id: "tool_" + n, name: action[0], input: {} },
			{ type: "input_json_delta", partial_json: JSON.stringify(action[1]) },
		);
	else block(1, { type: "text", text: "" }, { type: "text_delta", text: "done" });
	emit("message_delta", { delta: { stop_reason: action ? "tool_use" : "end_turn", stop_sequence: null }, usage });
	emit("message_stop");
	res.end();
}
export function protocolFixture(api) {
	if (api === "anthropic-messages") return { model: "claude-local", reply: anthropic };
	if (api === "google-generative-ai") return { model: "gemini-3-pro", reply: google };
	if (api === "openai-codex-responses")
		return {
			model: "gpt-local",
			reply: (res, n, action, t) => respond(res, n, action, t, true),
			key:
				"local." +
				Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "mock" } })).toString(
					"base64url",
				) +
				".fixture",
		};
}
