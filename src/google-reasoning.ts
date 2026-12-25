import { sourceProtocol } from "./protocol.ts";
import type { MessageLike, MessagePart } from "./entries.ts";

// generateContent Thought signatures FAQ. A validation placeholder carries
// no encrypted history. It belongs only on the first parallel function call.
export const GOOGLE_DUMMY = "skip_thought_signature_validator";

// Pi's generateContent converter accepts standard or URL-safe Base64.
export function googleSignature(part: MessagePart) {
	const sig = part.type === "toolCall" ? part.thoughtSignature :
		part.type === "thinking" ? part.thinkingSignature : part.type === "text" ? part.textSignature : undefined;
	return typeof sig === "string" && sig.length % 4 === 0 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(sig)
		? sig : undefined;
}

export function signedGoogleStep(m: MessageLike, api = sourceProtocol(m.api)) {
	return m.role === "assistant" && api === "google-generative-ai" &&
		/^(?:openrouter\/)?(?:google\/)?gemini-[34](?:[-.:]|$)/i.test(m.model ?? "") &&
		m.stopReason !== "error" && m.stopReason !== "aborted" &&
		Array.isArray(m.content) && m.content.some(p => p.type === "toolCall") &&
		m.content.some(p => {
			const sig = googleSignature(p);
			return sig !== undefined && sig !== GOOGLE_DUMMY;
		});
}

/** Remove all carriers together. Keep commentary and executable fields intact. */
export function releaseReasoning(m: MessageLike, api = sourceProtocol(m.api)): MessageLike {
	if (!signedGoogleStep(m, api) || !Array.isArray(m.content)) return m;
	let first = true;
	const content = m.content.filter(p => p.type !== "thinking").map(p => {
		if (p.type === "text") {
			const { textSignature, ...text } = p;
			return text;
		}
		if (p.type !== "toolCall") return p;
		const { thoughtSignature, ...call } = p;
		if (!first) return call;
		first = false;
		return { ...call, thoughtSignature: GOOGLE_DUMMY };
	});
	return { ...m, content };
}
