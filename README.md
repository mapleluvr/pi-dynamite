# pi-dynamite

A Pi Coding Agent extension that projects an append-only session into a smaller request context. It combines Agent-selected edits, a stable displayed prefix and a final capacity check. Asynchronous summarization is optional. The original session transcript is not rewritten.

**Compatibility:** the enabled adapter checks full-history OpenAI Responses and Chat Completions. Unsupported payloads or missing measurement evidence can pause sending. Read [admission and takeover](docs/ctx-runtime-model.md#final-admission-and-takeover) first. For an isolated, single-manager Pakka run use the [trial launcher](docs/pakka-trial.md) instead of changing the global installation.

## Install

Install this package from a local checkout:

```text
pi install D:\Pi\extensions\pi-dynamite
```

For a one-invocation trial without changing package settings:

```text
pi -e D:\Pi\extensions\pi-dynamite
```

The extension imports Pi's `pi-ai` and `pi-coding-agent` APIs as peer dependencies and does not bundle them. Review [docs/ctx-runtime-model.md](docs/ctx-runtime-model.md) for the runtime contract and storage layout.

### Separate profiles

To isolate settings and sidecars for one experiment while keeping Pi's own login and sessions, load a single local extension that calls the named `registerDynamite(pi, absoluteDirectory)` export from `pi-dynamite/index.ts`. Choose a private user-owned directory outside the repository. Its `dynamite/` child holds config and session state, including changes made through `/dynamite`. Register only this entry point for that process. Normal loading still uses Pi's agent directory.

## Commands

- `/dynamite` opens the Pi UI settings dialog for projection, thresholds, protected tail, compression windows, the compressor model, per-model attempts, and ordered fallback models. The active session model is only a final fallback when explicitly enabled.
- `/ctx-info` reports the active session's projection, queue, compression, token-accounting, and model ledger state. `/ctx-info <sessionId>` reads that session's sidecar without a live session view.
- `/ctx-reduce <tags>` queues raw message ordinals (`#4`, `#2,5-7`) or completed blocks (`Compaction:2-3`) for reduction.
- `/ctx-flush` applies ready blocks, pair edits and queued reductions immediately.
- `/ctx-takeover cut` authorizes one local conversion of the current branch. Submit the next input yourself.

The model-side `ctx_reduce` tool shares the `/ctx-reduce` queue. Queueing does not change the current request; ready changes stay queued while there is headroom. They take effect on pressure, a compatible rewrite, or `/ctx-flush`. With no usable occupancy signal, queue volume or three more successful requests can also trigger a batch.

The model can use `ctx_search` and `ctx_expand` to read original material from this session path, even after a reduction, and `ctx_compress` to replace contiguous ranges, rewrite or merge active summaries, or edit completed tool pairs. For example, keep result #25 and omit large string arguments with `{"id":"trim-7","edits":[{"resultTag":25,"mode":"replace","changes":[{"key":"/result","keep":true}]}]}`. See [reading and editing](docs/ctx-runtime-model.md#reading-evidence-and-editing-tool-pairs). These tools need exclusive names: do not load another context manager that registers them in the same Pi process.

Large text results and serialized call arguments carry separate sizes, including calls to other plugins. A trusted billing profile adds immediate assistant output and the previous step's input growth on the next batch. To release a completed group's arguments, mark the assistant and **all** results only when none is needed. [How whole interactions are projected](docs/ctx-runtime-model.md#2-request-projection). Review reminders and numbers can be disabled independently. See [feedback, optional tokenizers and route configuration](docs/ctx-runtime-model.md#request-only-feedback-for-the-model).

## Runtime boundary

- A Pi `context` hook projects each outgoing request using the canonical session projection, including append-only context edits.
- Ordinals are assigned against the raw append-only entries, so omitted messages do not renumber later tags.
- Summaries are generated through Pi's exported `compact()` API with the selected model's Pi-resolved credentials. Compression windows are fixed before the first call; each model gets the configured number of attempts on the same window before the ordered fallback chain is tried.
- Projection and reduction affect request messages only. The plugin does not write Pi session entries, replace Pi's `/compact`, or claim ownership of host storage.
- The extension uses a Session SQLite journal under the selected profile's `dynamite/` directory. A compatible old Dynamite sidecar is imported read-only. Preserve the original profile and transcript.
- An unaligned request pauses at the provider boundary. A permitted History Cut leaves a search marker in the outgoing history.

The default configuration is created at `~/.pi/agent/dynamite/config.json` (or under the active Pi agent directory). Values and constraints are documented in [docs/ctx-runtime-model.md](docs/ctx-runtime-model.md).

## Development

Use Node 24 and the lockfile for the Pi 1.10.0 test harness. `npm test` checks the pinned [standalone Dynamite export](docs/feedback-source.md) and runs an isolated CLI test against a local synthetic provider.

```text
npm ci
npm test
npm run typecheck
npm run test:wire
```
