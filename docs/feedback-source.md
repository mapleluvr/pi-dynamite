# Standalone context exports

The public `@pakka/dynamite/step-feedback` export provides token labels, request evidence, review selection, reduction receipts, argument weighting and source-bound spent interactions. `@pakka/dynamite/application-policy` provides occupancy estimates, pressure and application scheduling. `@pakka/dynamite/context-retrieval` provides scoped search, budgeting and progressive reads; `@pakka/dynamite/tool-pairs` validates edits and folds the effective interaction. Pi retains the adapter, token profiles, native message projection and Session SQLite journal and transport admission. The Pi package needs no Pakka runtime or sibling checkout.

Local development provenance:

- Source: `pakka-dynamite`, branch `pakka/step-feedback`, working changes on `bb7c6450e43923a8a8f487a4a43839cb502354ec`. Source Git blobs: `src/step-feedback.ts` at `3253e6078e3569d74fb191e7bec3e4e72fe777d8`, `src/application-policy.ts` at `88fc2e54a2a0d49990d992aabc502b9d2458704a`, `src/context-retrieval.ts` at `bc5fdd7dfe852331e7b454f0e70c79900db5c707`, `src/tool-pairs.ts` at `b968e74fa3d4d4b42e35ea030d02778a93a1c50e`. The base commit by itself does not contain the export.
- Upstream development build: Node 24.15.0, npm 11.12.1, TypeScript 7.0.2, locked dependencies, `npm run build` and `npm pack`. Local `pakka-dynamite-0.5.0.tgz` SHA-256 `6f553bf3c901b785cd04fa0690c26d0b7fc537d2e90ee5ae554a5984f359707d`. Use the export hashes in `scripts/feedback-vendor.mjs` for identity across repacks.
- The JS and declaration pair for each module under `src/vendor/` is generated. Retain them byte-for-byte. Do not edit downstream. The upstream package is private and has no license grant in its manifest. This local integration confers no publication or redistribution permission. Check rights before external distribution.

To refresh, review the source and public entry, run the upstream tests and build, verify the resulting export hashes and update pins and provenance if the reviewed source changes. In this checkout:

```text
node scripts/feedback-vendor.mjs <absolute-path-to-reviewed-tgz>
node scripts/feedback-vendor.mjs
npm run typecheck
npm test
```

Import uses the archive's declared export paths, verifies all eight byte streams before writing and reads no installed Pakka internals. The standalone verification step in `npm test` requires no archive. Local tokenizers are optional; the locked test environment includes them for the explicit encoding test.
