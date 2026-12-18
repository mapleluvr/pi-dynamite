# pi-dynamite

pi-dynamite is a Pi Coding Agent extension. Its runtime contract is defined in [ctx-runtime-model.md](ctx-runtime-model.md). The historical product-design discussion is kept separately in [dynamite-design-notes.md](dynamite-design-notes.md); proposals there are not promises about the current runtime.

## Runtime ownership

- Pi owns the session tree, append-only JSONL transcript, model registry, provider auth, UI, and native compaction behavior.
- pi-dynamite reads the current session through Pi's `ReadonlySessionManager` projection and checks the full-history payload exposed by Pi's [supported API converters](ctx-runtime-model.md#changing-protocols). An explicit takeover or emergency cut can shorten its message list.
- Projection never edits the source transcript. A user-issued `/ctx-dig` starts a custom message turn through Pi, which stores it in the new session. Pi owns `/compact` and compaction entries.
- Plugin settings use a profile configuration file. The Session SQLite journal preserves changes, receipts, prepared display decisions and omission boundaries.

## Implemented features

- Stable `#N` message ordinals, queued reduction, completed-block replacement, and hidden host-summary boundaries.
- Request-only sizing and a combined backlog / pressure review on ordinary tool receipts, including a pre-application opportunity to assess the user’s target.
- Accumulate under target. Apply on pressure, compatible prefix rewrites (including a confirmed model switch) or `/ctx-flush`; fall back to volume and bounded waiting when occupancy is unavailable.
- [Local tokenizer families](ctx-runtime-model.md#tokenizer-families-and-model-switches) by reviewed model ID or explicit route, independent of usage calibration and model-switch cache policy. Pi extensions can still edit the checked payload later. Use one manager; prefer Pakka for stronger host controls.
- Optional asynchronous, step-aligned P1 summarization through Pi's exported `compact()` pipeline.
- [Adaptive context occupancy](ctx-runtime-model.md#6-usage-accounting) from projected material and validated usage. Separate local entry sizes for protection and queue estimates; raw counters remain available for diagnostics.
- Local route checks and explicit task recovery via `/ctx-check`, `/ctx-continue` and `/ctx-cancel`. A continuation starts a Pi turn using existing evidence; withdrawal appends a visible message without model generation.
- Local help on all commands. `/ctx-info`, `/ctx-reduce`, `/ctx-flush`, `/ctx-takeover cut` and `/dynamite` support inspection and edits on the current branch.
- [Working history and Agent notes](ctx-runtime-model.md#working-history-and-agent-notes): agents can prepare the next handoff with `ctx_write` alongside `ctx_reduce` and `ctx_compress`. Users can inspect drafts, withdraw a revision, and trace tool effects and decisions locally. Agents can use `ctx_search` and `ctx_expand` to check the same evidence.
- [Local Pi workers](ctx-runtime-model.md#local-pi-workers): optional pi-subagents integration, shared profile preferences, independent child state and permission-aware active management.
- [Session archaeology](ctx-runtime-model.md#session-archaeology): `/ctx-dig [topic]` grants one run of read-only `ctx_dig` against prior Pi transcripts in the same cwd and session directory. The agent checks historical evidence against live work without migrating another manager’s state.
- On-demand reads on the current session path, search hints and bounded field reads. Completed tool pairs, direct range replacements and Agent-authored P1 merges share the application schedule.

The plugin does not currently generate or merge P2/P3 graphs, produce P4 navigation hints, run an independent semantic validator, maintain a project-wide session index, restore material in place, delegate model-requested edits, or perform an automatic cold-start backfill. The design note records these as unimplemented directions.

## Verification

The Node suite covers the runtime, host adapter, Pi converters and five loopback API paths, including switching within one running Session. `npm run typecheck` checks the integration against Pi API types. `npm run test:wire` exercises Pi, the local cache simulator and admission on OpenAI Responses and Chat Completions. See [Pakka trial](pakka-trial.md) for operating limits.
