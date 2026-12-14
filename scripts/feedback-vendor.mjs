// Reproducible private-package intake. Only the standalone public entries, no Pakka host.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const pins = {
  "step-feedback.js": "28954fdb700a44e14e256c4f25fc51d559bea6a8fce57aba858bf09842bf1994",
  "step-feedback.d.ts": "43f0e79b98e5fcdb5a9858db8d91922c8c762b2fd536fcaa30bc0e052685f27e",
  "application-policy.js": "edbf7349ccd7c56933ca4d917758b9212f093b4e32c787678850bd46e175919e",
  "application-policy.d.ts": "00a131b58a6af367909450608072352cbf18cae04fce475074056b910ef33fc7",
  "context-retrieval.js": "e832cf73868056b93a1470974a89bcf8b160e7d8319b330b5ff5f2a217ef0152",
  "context-retrieval.d.ts": "67f574ab6846b5790d86b2f346d14bcac6699a70f348a11194ab12e2a2bbeb81",
  "tool-pairs.js": "8ee2f8249b285dd8e65048f83046041c1d623da1cf54143ab710d8d75cff684e",
  "tool-pairs.d.ts": "a4e5e4145ec5b7fe24466936bcd45c1c88a91c811cc3e8de37b5d74c5d41bb16",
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
