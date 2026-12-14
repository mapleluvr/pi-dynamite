// @ts-check
// Shared by the standalone CLI and the explicit, confirmed Pi command.
// Never load model code or pass Pi credentials to a vocabulary host.
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
/** @typedef {NonNullable<ReturnType<typeof import("./tokenizer-families.ts").assetFor>>} Asset */

/** @param {Asset} asset */
export function vocabularyURL(asset) {
	return (
		"https://huggingface.co/" + asset.repo + "/resolve/" + asset.revision + "/" + (asset.file ?? "tokenizer.json")
	);
}

/**
 * @param {string} dir
 * @param {Asset} asset
 * @param {{source?: string, signal?: AbortSignal, fetch?: typeof fetch}} [options]
 */
export async function installVocabulary(dir, asset, options = {}) {
	const dest = join(dir, asset.sha256 + extname(asset.file ?? "tokenizer.json"));
	/** @param {Buffer} bytes */
	function verify(bytes) {
		if (bytes.length !== asset.size || createHash("sha256").update(bytes).digest("hex") !== asset.sha256)
			throw Error("Tokenizer checksum mismatch. Check the pinned revision and file; no replacement performed.");
		return bytes;
	}
	async function download() {
		const timeout = AbortSignal.timeout(90000);
		const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
		const response = await (options.fetch ?? fetch)(vocabularyURL(asset), { signal, credentials: "omit" });
		if (!response.ok || !response.body) throw Error("Tokenizer download failed: HTTP " + response.status);
		/** @type {Uint8Array[]} */
		const chunks = [];
		let length = 0;
		for await (const chunk of response.body) {
			length += chunk.length;
			if (length > asset.size) throw Error("Tokenizer exceeds expected size");
			chunks.push(chunk);
		}
		return Buffer.concat(chunks);
	}
	const present = await readFile(dest).catch((error) => {
		if (error.code !== "ENOENT") throw error;
	});
	if (present) verify(present);
	else {
		const bytes = verify(options.source ? await readFile(options.source) : await download());
		options.signal?.throwIfAborted();
		await mkdir(dir, { recursive: true });
		const temp = await mkdtemp(join(dir, ".install-"));
		try {
			const file = join(temp, "data");
			await writeFile(file, bytes, { mode: 0o600 });
			options.signal?.throwIfAborted();
			// Publish atomically; concurrent installers must verify the winner.
			try {
				await link(file, dest);
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
				verify(await readFile(dest));
			}
		} finally {
			await rm(temp, { recursive: true });
		}
	}
	return dest;
}
