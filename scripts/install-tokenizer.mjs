// Explicit, one-family installation. No model code, credentials or Pi startup.
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import assets from "../src/tokenizer-assets.json" with { type: "json" };
import { installVocabulary, vocabularyURL } from "../src/install-tokenizer.mjs";

const [name, source, ...extra] = process.argv.slice(2);
if (!Object.hasOwn(assets, name) || extra.length) {
	console.error("Usage: node scripts/install-tokenizer.mjs FAMILY [local-tokenizer-file]");
	console.error("Available families: " + Object.keys(assets).join(", "));
	process.exitCode = 1;
} else {
	const asset = assets[name];
	const root = resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
	console.log(name, asset.license, vocabularyURL(asset));
	console.log("Verified", await installVocabulary(join(root, "dynamite", "tokenizers"), asset, { source }));
}
