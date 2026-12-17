# Standalone context exports

The public `@pakka/dynamite/step-feedback` export provides token labels, request evidence, review selection, reduction receipts, argument weighting and source-bound spent interactions. `@pakka/dynamite/application-policy` provides occupancy estimates, pressure and application scheduling. `@pakka/dynamite/context-retrieval` provides scoped search, budgeting and progressive reads; `@pakka/dynamite/tool-pairs` validates edits and folds the effective interaction. Pi retains the adapter, token profiles, native message projection and Session SQLite journal and transport admission. The Pi package needs no Pakka runtime or sibling checkout.

Local development provenance:

- Source: [`pakka-dynamite` commit `cda76cc`](https://github.com/mapleluvr/pakka-dynamite/commit/cda76cc1aee06294fb756b04833fcf8b1aea9114). The build below used the same source blobs before commit on `5353dd4ecac58757afd1ff246b4d7d6df34146b3`. Source Git blobs: `src/step-feedback.ts` at `ea159277d37d8f380f46353dc2ac2c89a5e395b8`, `src/application-policy.ts` at `6dda8e5f6682c1f7a45297ddff35b67bfa738da1`, `src/context-retrieval.ts` at `bc5fdd7dfe852331e7b454f0e70c79900db5c707`, `src/tool-pairs.ts` at `0937a19579a76d7a8eb37ab8394d7a57a5468bac`. Pi supplies material evidence and the current cleanup review to step feedback, and opts into the result overlay for Pair edits. The planner accepts the opt-in `prefixInvalidated` input. The adapter supplies independent, branch-bound evidence; resetting planner scope alone confers no ride.
- Upstream development build: Node 24.15.0, npm 11.12.1, TypeScript 7.0.2, locked dependencies, `npm run build` and `npm pack`. Local `pakka-dynamite-0.5.0.tgz` SHA-256 `e935fc645f539db3e0d5e3d445e6427e211f753234b135f48f68204eddb40bbe`. Use the export hashes in `scripts/feedback-vendor.mjs` for identity across repacks.
- The JS and declaration pair for each module under `src/vendor/` is generated. Retain them byte-for-byte. Do not edit downstream. The upstream repository is public. Its npm manifest marks the package private and grants no license. Visibility of these sources does not by itself grant redistribution rights.

To refresh, review the source and public entry, run the upstream tests and build, verify the resulting export hashes and update pins and provenance if the reviewed source changes. In this checkout:

```text
node scripts/feedback-vendor.mjs <absolute-path-to-reviewed-tgz>
node scripts/feedback-vendor.mjs
npm run typecheck
npm test
```

Import uses the archive's declared export paths, verifies all eight byte streams before writing and reads no installed Pakka internals. The standalone verification step in `npm test` requires no archive. Local tokenizers are optional; the locked test environment includes them for the explicit encoding test.
