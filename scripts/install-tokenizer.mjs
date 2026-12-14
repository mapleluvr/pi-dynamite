// Explicit, one-family installation. No model code, credentials or Pi startup.
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import assets from "../src/tokenizer-assets.json" with { type: "json" };

const [name, source, ...extra] = process.argv.slice(2);
if (!Object.hasOwn(assets, name) || extra.length) {
	console.error("Usage: node scripts/install-tokenizer.mjs FAMILY [local-tokenizer-file]");
	console.error("Available families: " + Object.keys(assets).join(", "));
	process.exitCode = 1;
} else {
	const asset = assets[name];
	const root = resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
	const dir = join(root, "dynamite", "tokenizers");
	const filename = asset.file ?? "tokenizer.json";
	const dest = join(dir, asset.sha256 + extname(filename));
	const verify = bytes => {
		if (bytes.length !== asset.size || createHash("sha256").update(bytes).digest("hex") !== asset.sha256)
			throw Error("Tokenizer checksum mismatch. Check the pinned revision and file; no replacement performed.");
		return bytes;
	};
	const url = "https://huggingface.co/" + asset.repo + "/resolve/" + asset.revision + "/" + filename;
	async function download() {
		const response = await fetch(url, {signal: AbortSignal.timeout(90000)});
		if (!response.ok || !response.body) throw Error("Tokenizer download failed: HTTP " + response.status);
		const chunks = [];
		let length = 0;
		for await (const chunk of response.body) {
			length += chunk.length;
			if (length > asset.size) throw Error("Tokenizer exceeds expected size");
			chunks.push(chunk);
		}
		return Buffer.concat(chunks);
	}
	console.log(name, asset.license, url);
	const present = await readFile(dest).catch(error => {
		if (error.code !== "ENOENT") throw error;
	});
	if (present) verify(present);
	else {
		const bytes = verify(source ? await readFile(source) : await download());
		await mkdir(dir, { recursive: true });
		const temp = await mkdtemp(join(dir, ".install-"));
		try {
			const file = join(temp, "data");
			await writeFile(file, bytes, {mode: 0o600});
			// Atomic and exclusive, including concurrent installers.
			try { await link(file, dest); }
			catch (error) {
				if (error.code !== "EEXIST") throw error;
				verify(await readFile(dest));
			}
		} finally {
			await rm(temp, {recursive:true});
		}
	}
	console.log("Verified", dest);
}
