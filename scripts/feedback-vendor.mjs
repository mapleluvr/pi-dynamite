// Reproducible private-package intake. Only the standalone public entries, no Pakka host.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const pins = {
  "step-feedback.js": "9032555bfd4fa4806706b1c71726098474d584122f49a798405d98b175bc6b9a",
  "step-feedback.d.ts": "d833e7ce4e22c88f19d649ff639851bb02ac260f9252e387592f740c29d8ab0b",
  "application-policy.js": "9e54d26140929e5c0b08965432f5cbbbbd7f64a8470a2288164938ce4d9856b1",
  "application-policy.d.ts": "df597073751e88950ff57f9f0a68c8f9d64b00eb445e1d2f3c74d7ea5ad996ca",
  "context-retrieval.js": "6926e26f08e65d006c89a26a3ce1fe7fe76dbac1404953c34c7d29ca8c8de2c7",
  "context-retrieval.d.ts": "9c5856f049c6a0100a41d46199a8d8a70b47855d266262edcc4033c1e95e08a3",
  "tool-pairs.js": "58c2dc96e4ef01e9a3cc873245819e22d13c9fef0b9f313b1312ef3e04edc530",
  "tool-pairs.d.ts": "b69249cace75468e218b608405cebd42362e259c6642c5aea685425d057ee81c",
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
