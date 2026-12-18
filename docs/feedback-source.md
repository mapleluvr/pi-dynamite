# Standalone context exports

The public `@pakka/dynamite/step-feedback` export provides token labels, request evidence, review selection, reduction receipts, argument weighting and source-bound spent interactions. `@pakka/dynamite/application-policy` provides occupancy estimates, pressure and application scheduling. `@pakka/dynamite/context-retrieval` provides scoped search, budgeting and progressive reads; `@pakka/dynamite/tool-pairs` validates edits and folds the effective interaction. Pi retains the adapter, token profiles, native message projection and Session SQLite journal and transport admission. The Pi package needs no Pakka runtime or sibling checkout.

Local development provenance:

- Source: [`pakka-dynamite` commit `74e8959`](https://github.com/mapleluvr/pakka-dynamite/commit/74e895947e1904ff269d984e0a290f07845a37c8). The build below used the same source blobs before commit on `cda76cc1aee06294fb756b04833fcf8b1aea9114`. Source Git blobs: `src/step-feedback.ts` at `7b38665502a9c1ec16f304b9ad24beae6983c8e9`, `src/application-policy.ts` at `6dda8e5f6682c1f7a45297ddff35b67bfa738da1`, `src/context-retrieval.ts` at `e7d9d74ed7e2e764def239ffccf4eef24380d485`, `src/tool-pairs.ts` at `23933ef69cb3ebae1c504d66d64e7ba9371a05ba`. Pi supplies the current branch and authorized original documents for direct reads, limits source previews on search hits, and opts into the result overlay for Pair edits. Explicit group marks keep their existing proof encodings. Pi reconstructs missing proofs from Session originals and checks them against actual hook messages.
- Upstream development build: Node 24.15.0, npm 11.12.1, TypeScript 7.0.2, locked dependencies, `npm run build` and `npm pack`. Local `pakka-dynamite-0.5.0.tgz` SHA-256 `c3ab27846e0609148b2b9fd2f0bf85fcf4d2db4a9c933587788b951c385acb0f`. Use the export hashes in `scripts/feedback-vendor.mjs` for identity across repacks.
- The JS and declaration pair for each module under `src/vendor/` is generated. Retain them byte-for-byte. Do not edit downstream. The upstream repository is public. Its npm manifest marks the package private and grants no license. Visibility of these sources does not by itself grant redistribution rights.

To refresh, review the source and public entry, run the upstream tests and build, verify the resulting export hashes and update pins and provenance if the reviewed source changes. In this checkout:

```text
node scripts/feedback-vendor.mjs <absolute-path-to-reviewed-tgz>
node scripts/feedback-vendor.mjs
npm run typecheck
npm test
```

Import uses the archive's declared export paths, verifies all eight byte streams before writing and reads no installed Pakka internals. The standalone verification step in `npm test` requires no archive. Local tokenizers are optional; the locked test environment includes them for the explicit encoding test.
