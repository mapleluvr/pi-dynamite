// Stateful, input-only simulation; no dependency on Pi or Dynamite.
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
const req = createRequire(import.meta.url);
const enc = new (req("ai-tokenizer").Tokenizer)(req("ai-tokenizer/encoding/o200k_base"));
const hash = (x) => createHash("sha256").update(x).digest("hex");
export function wireSegments(url, body) {
	if (body.previous_response_id || body.conversation) throw Error("server-side history unsupported");
	const chat = url === "/v1/chat/completions";
	if (!chat && url !== "/v1/responses") throw Error("unexpected endpoint");
	const history = chat ? body.messages : body.input;
	if (!Array.isArray(history)) throw Error("expected complete prompt");
	const parts = [];
	for (const key of ["tools", "tool_choice", "response_format", "text", "instructions"]) {
		if (body[key] !== undefined) parts.push([key, JSON.stringify([key, body[key]])]);
	}
	for (const [i, m] of history.entries()) {
		const type = m.role ?? m.type;
		if (!type || (m.type === "reasoning" && m.encrypted_content) || m.type === "item_reference")
			throw Error("unsupported item");
		if (Array.isArray(m.content) && m.content.some((v) => /image|audio|file/.test(v.type)))
			throw Error("text only");
		parts.push([i + ":" + type, JSON.stringify(m)]);
	}
	return parts;
}
function common(a, b) {
	let i = 0;
	while (i < a.length && i < b.length && a[i] === b[i]) i++;
	return i;
}
export class PrefixCache {
	#sets = new Map();
	#tokens = new Map();
	constructor({ minimum = 1024, block = 128, ttl = Infinity, enabled = true, history = 32 } = {}) {
		for (const n of [minimum, block, history])
			if (!Number.isSafeInteger(n) || n <= 0) throw Error("invalid cache geometry");
		if (!(ttl > 0)) throw Error("invalid TTL");
		Object.assign(this, { minimum, block, ttl, enabled, history });
	}
	request(url, body, partition, tick) {
		const scope = JSON.stringify([partition, url, body.model, body.prompt_cache_key ?? null]);
		const parts = wireSegments(url, body);
		const segments = parts.map(([name, value]) => {
			const key = hash(value);
			let tokens = this.#tokens.get(key);
			if (!tokens) {
				tokens = enc.encodeOrdinary(value + "\n");
				if (this.#tokens.size >= 512) this.#tokens.delete(this.#tokens.keys().next().value);
				this.#tokens.set(key, tokens);
			}
			return { name, tokens };
		});
		return { ...this.observe(scope, segments, tick), digest: hash(JSON.stringify(parts)) };
	}
	observe(scope, segments, tick) {
		const lines = this.#sets.get(scope) ?? [];
		const last = lines.at(-1);
		const live = lines.filter((e) => tick - e.tick < this.ttl);
		const all = Int32Array.from(segments.flatMap((s) => [...s.tokens]));
		let lcp = 0,
			from = null;
		for (const row of live) {
			const n = common(row.all, all);
			if (n >= lcp) {
				lcp = n;
				from = row.tick;
			}
		}
		const quantize = (n) => (n < this.minimum ? 0 : Math.floor(n / this.block) * this.block);
		const hit = this.enabled ? quantize(lcp) : 0;
		const prev = last ? common(last.all, all) : 0;
		let changed = "cold";
		if (last) {
			if (prev === last.all.length) changed = prev === all.length ? "identical" : "append";
			else {
				let end = 0;
				changed = segments.find((s) => (end += s.tokens.length) > prev)?.name ?? "shorter";
			}
		}
		live.push({ all, tick });
		this.#sets.set(scope, live.slice(-this.history));
		return {
			total: all.length,
			lcp,
			hit,
			fresh: all.length - hit,
			from: hit ? from : null,
			changed,
			prev,
			prior: last?.all.length ?? 0,
		};
	}
}
