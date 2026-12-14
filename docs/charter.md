# pi-dynamite

pi-dynamite is a Pi Coding Agent extension. Its runtime contract is defined in [ctx-runtime-model.md](ctx-runtime-model.md). The historical product-design discussion is kept separately in [dynamite-design-notes.md](dynamite-design-notes.md); proposals there are not promises about the current runtime.

## Runtime ownership

- Pi owns the session tree, append-only JSONL transcript, model registry, provider auth, UI, and native compaction behavior.
- pi-dynamite reads the current session through Pi's `ReadonlySessionManager` projection and checks the resulting full-history OpenAI payload before sending. An explicit takeover or emergency cut can shorten its message list.
- The plugin never appends session entries and does not override `/compact` or write Pi compaction entries.
- Plugin settings use a profile configuration file. The Session SQLite journal preserves changes, receipts, prepared display decisions and omission boundaries.

## Implemented features

- Stable `#N` message ordinals, queued reduction, completed-block replacement, and hidden host-summary boundaries.
- Request-only sizing and a combined backlog / pressure review on ordinary tool receipts, including a pre-application opportunity to assess the user’s target.
- Accumulate under target. Apply on pressure, compatible prefix rewrites or `/ctx-flush`; fall back to volume and bounded waiting when occupancy is unavailable.
- Optional asynchronous, step-aligned P1 summarization through Pi's exported `compact()` pipeline.
- Billed usage accounting with a heuristic estimate for entries that do not have provider usage.
- `/ctx-info`, `/ctx-reduce`, `/ctx-flush`, `/ctx-takeover cut`, `/dynamite`, and the model-side `ctx_reduce`, `ctx_search`, `ctx_expand` and `ctx_compress` tools.
- On-demand reads on the current session path, search hints and bounded field reads. Completed tool pairs, direct range replacements and Agent-authored P1 merges share the application schedule.

The plugin does not currently generate or merge P2/P3 graphs, produce P4 navigation hints, run an independent semantic validator, search other sessions, restore material in place, delegate model-requested edits, or perform an automatic cold-start backfill. The design note records these as unimplemented directions.

## Verification

The core runtime and Pi session adapter are covered by the Node test suite. `npm run typecheck` checks the integration against the Pi API types. `npm run test:wire` exercises Pi, the local cache simulator and admission on both supported protocol converters. See [Pakka trial](pakka-trial.md) for operating limits.
