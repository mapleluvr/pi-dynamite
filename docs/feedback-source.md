# Standalone context exports

The public `@pakka/dynamite/step-feedback` export provides token labels, request evidence, review selection, reduction receipts, argument weighting and source-bound spent interactions. `@pakka/dynamite/application-policy` provides occupancy estimates, pressure and application scheduling. `@pakka/dynamite/context-retrieval` provides scoped search, budgeting and progressive reads; `@pakka/dynamite/tool-pairs` validates edits and folds the effective interaction. Pi retains the adapter, token profiles, native message projection and Session SQLite journal and transport admission. The Pi package needs no Pakka runtime or sibling checkout.

Local development provenance:

- Source: [`pakka-dynamite` commit `1d7c234`](https://github.com/mapleluvr/pakka-dynamite/commit/1d7c23469d21ccb2e4f7cd67299a2530bfee3481). The development build below used the same source blobs before commit on `afe326a8fd4dc109a079b2106b603575707eea83`. Source Git blobs: `src/step-feedback.ts` at `3253e6078e3569d74fb191e7bec3e4e72fe777d8`, `src/application-policy.ts` at `c81dbd69c05109186acfb5371d3ab792e967a5d9`, `src/context-retrieval.ts` at `bc5fdd7dfe852331e7b454f0e70c79900db5c707`, `src/tool-pairs.ts` at `b968e74fa3d4d4b42e35ea030d02778a93a1c50e`. The planner adds the opt-in `prefixInvalidated` input. The adapter supplies independent, branch-bound evidence; resetting planner scope alone confers no ride.
- Upstream development build: Node 24.15.0, npm 11.12.1, TypeScript 7.0.2, locked dependencies, `npm run build` and `npm pack`. Local `pakka-dynamite-0.5.0.tgz` SHA-256 `64ac2faab8847f9ace7ce18e1935398ec2a9e1157d89bda9a1e118cb4f32c804`. Use the export hashes in `scripts/feedback-vendor.mjs` for identity across repacks.
- The JS and declaration pair for each module under `src/vendor/` is generated. Retain them byte-for-byte. Do not edit downstream. The upstream repository is public. Its npm manifest marks the package private and grants no license. Visibility of these sources does not by itself grant redistribution rights.

To refresh, review the source and public entry, run the upstream tests and build, verify the resulting export hashes and update pins and provenance if the reviewed source changes. In this checkout:

```text
node scripts/feedback-vendor.mjs <absolute-path-to-reviewed-tgz>
node scripts/feedback-vendor.mjs
npm run typecheck
npm test
```

Import uses the archive's declared export paths, verifies all eight byte streams before writing and reads no installed Pakka internals. The standalone verification step in `npm test` requires no archive. Local tokenizers are optional; the locked test environment includes them for the explicit encoding test.
