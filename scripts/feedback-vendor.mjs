// Reproducible private-package intake. Only the standalone public entries, no Pakka host.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const pins = {
  "step-feedback.js": "d97bc65476a7202cfa3df4b2b724b722f8f22f016668cb9eebffb97c02c4ecae",
  "step-feedback.d.ts": "14a4eaac4e60b1ebdc23bb1da93e5608db4c753469521f7c9f9f0335e360f894",
  "application-policy.js": "9e54d26140929e5c0b08965432f5cbbbbd7f64a8470a2288164938ce4d9856b1",
  "application-policy.d.ts": "df597073751e88950ff57f9f0a68c8f9d64b00eb445e1d2f3c74d7ea5ad996ca",
  "context-retrieval.js": "e832cf73868056b93a1470974a89bcf8b160e7d8319b330b5ff5f2a217ef0152",
  "context-retrieval.d.ts": "67f574ab6846b5790d86b2f346d14bcac6699a70f348a11194ab12e2a2bbeb81",
  "tool-pairs.js": "ed71eb9af8d5ec9cd5991286b35180f2c51fc8d27d9e2ef72d669ef9dc5954be",
  "tool-pairs.d.ts": "3b6ad5991d964f7fbffed19d25c96fb15a54a7367d72a9500723e1ef4a1fb17b",
};
const root = new URL("../src/vendor/", import.meta.url);
const archive = process.argv[2];
const read = path => execFileSync("tar", ["-xOf", resolve(archive), "package/" + path]);
if (archive) {
  const pkg = JSON.parse(read("package.json"));
  for (const name of ["step-feedback","application-policy","context-retrieval","tool-pairs"]) {
    const entry = pkg.exports?.["./" + name];
    if (pkg.name !== "@pakka/dynamite" || entry?.import !== "./dist/src/" + name + ".js" ||
        entry?.types !== "./dist/src/" + name + ".d.ts") throw Error("Unexpected public entry: " + name);
  }
}
const files = Object.entries(pins).map(([name, expected]) => {
  const dest = new URL(name, root);
  const bytes = archive ? read("dist/src/" + name) : readFileSync(dest);
  const hash = createHash("sha256").update(bytes).digest("hex");
  if (hash !== expected) throw Error(name + " differs from reviewed export: " + hash);
  return { dest, bytes };
});
if (archive) {
  mkdirSync(root, {recursive:true});
  for (const {dest,bytes} of files) writeFileSync(dest,bytes);
}
console.log("Verified @pakka/dynamite feedback, application, retrieval and pair JS and declarations");
