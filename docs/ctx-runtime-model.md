# Runtime Model

This document describes the implemented pi-dynamite behavior. Product ideas that are not part of the implementation are explicitly separated in [dynamite-design-notes.md](dynamite-design-notes.md).

## 1. Pi integration boundary

Pi owns the transcript, session tree, provider requests, model registry, credentials, and native `/compact` behavior. pi-dynamite projects `messages` in `context`, then checks the converted body in `before_provider_request`. Load it last among extensions that can modify the payload. A History Cut may change the outgoing message list at that final boundary. It does not mutate session entries, call a session commit/cut API, register a compaction strategy, or replace Pi's `/compact` command.

For each hook call the adapter reads:

- Raw append-only entries and the current leaf from `ReadonlySessionManager`.
- Pi's canonical session projection, which has already applied append-only context edits.
- The live request messages and nullable usage from `ExtensionContext`.

Pi's `context` hook removes `role: "system"` messages before handlers run and restores its prompt/tool state afterward. The adapter therefore removes system-role messages from both raw-entry and canonical-projection conversions before alignment; system prompts are never ordinal targets. Pi also passes `bashExecution.excludeFromContext` messages through the hook, then drops them before provider conversion. The adapter keeps those messages only in the alignment sequence; they receive no ordinal and do not enter token accounting, protected-tail selection, or compression windows.

Raw entries establish stable ordinals and branch anchors. Canonical projection messages establish what the request actually contains. Entries omitted by a context edit keep their raw position but contribute no projected message. An enabled extension needs a matching projection at final admission. If alignment fails the earlier hook may return the input, but the last hook aborts the request. Throwing from a Pi 1.10.0 hook alone does not reliably prevent transmission.

### Final admission and takeover

The guarded adapter supports full-history `openai-completions` and `openai-responses`. Unknown layouts, unmeasured media or server references, and unverified state pause the request. The fixed Pakka trial has an explicit extension allowlist. Other extensions running after the guard, native transport internals and other providers are outside the tested boundary.

1. Count the transmitted items, instructions and tool definitions. Account for an explicit output limit. Without one, use the route's configured `hardInputTokens` (already net of the operator's reserve) or reserve the declared maximum output. This is local policy, not a discovery of server capacity. A route without a matching encoder can stop conservatively on byte counts; it cannot cut automatically.
2. For encrypted reasoning, require the original signature and matching trusted output usage. Inline images require `imageReserveTokens` per image. These allowances affect safe admission but cannot alone justify an automatic cut. Unsupported media or unknown usage may require a smaller input or a new Session.
3. An existing branch with assistant history and no confirmed managed path pauses above the **target**, including a fresh Pi Fork. Check `/ctx-info`, the original Session and the active profile. Raise the target within policy or issue `/ctx-takeover cut`, then submit the next input on that branch. This authorizes one conversion, with no auxiliary generation or automatic resubmission. Ready work is tried first. If that suffices, history stays intact.
4. In normal use, exceeding the target is allowed. With a measured excess beyond an explicit route input ceiling, drop eligible early Steps from the request until it fits the target if possible. Keep host boundaries, the latest user task, protected tail, tool pairs and one search marker. Check the result again. If mandatory input alone excludes a safe request, shorten it or start a new Session. If only the final wire measurement reveals pressure while a different plan is ready, use `/ctx-flush` and retry so Pi can regenerate its native messages.
5. Inspect omitted entries via `ctx_search` and `ctx_expand`. Reopen the same profile and Session to recover the projection. A Fork has a distinct identity; it does not copy a parent's projection or grant access to other Sessions.

## 2. Request projection

A visible raw message is tagged with its stable `[#N]` ordinal. A completed and committed `Compaction:N` block can replace the raw entries that produced it. Queued reductions are applied only when a trigger commits them:

1. A committed block replaces its covered raw messages.
2. A reduced compaction block is removed as a whole.
3. An applied pair edit renders the complete group as labelled history, preserving the other pairs.
4. A fully spent large interaction may be replaced as one historical record.
5. Other applied marks blank individual messages while preserving native tool pairing.

A plugin may take a long script, nested object or list and return only an ID. Marking the result alone removes its body. Marking the assistant alone removes its text and thinking, keeping native call IDs, names and exact argument values. Stale thought signatures are dropped on reduced calls. A shortened path or edit span would describe a different action, so the request path never calls `reduceToolCallArguments()` to rewrite arguments.

To release the inputs, mark the assistant and **every** paired result only when the entire interaction is spent. Separate submissions work. An `arguments retained` receipt means paired results are still unmarked. Once all marks apply, one generated history marker can stand in for the whole group:

```text
[completed tools #21: 2:catalog -> #22; 1:graph_form -> #24; arguments and results omitted; original in session]
```

The marker contains only safe tool labels, call positions and source ordinals. It never quotes a result as a user instruction. The raw Pi session is the source for reading the full interaction; the marker does not invoke tools or change compressor input. Use `ctx_search` or a direct `ctx_expand` read to find the original.

- Require a completed native `toolUse` assistant immediately followed by one explicitly successful, text-only result per call. Match unique IDs and names in any finish order, one message per entry. Reject ambiguous IDs, unknown parts, boundaries, extra results and unaligned hook tails.
- Require at least 1024 UTF-8 **bytes** of ordinary serialized arguments, a stable floor to keep small calls native across model and setting changes. A parallel `ctx_reduce` receipt can participate only when marked too. Other Dynamite management operations stay outside this path.
- A new eligible assistant mark stores a `callGroup` SHA-256 digest of the ordered source identities, ordinals and messages. A trigger preserves it through application. Check the actual hook messages, coverage and protection again before replacing anything. Legacy marks without that proof retain per-entry behavior. A malformed reduction record is skipped as a unit.

Branch summaries and Pi compaction entries are opaque boundaries. They are not numbered or reduced, compression windows do not cross them, and their contents pass through unchanged. These entries can occur in the transcript for reasons unrelated to pi-dynamite; the plugin does not create them.

A committed block must also preserve Pi-native tool associations in the current canonical projection. For every visible assistant `toolCall.id` that has one or more visible `toolResult.toolCallId` matches, the block covers every associated source entry or none of them. A legacy or otherwise partial block stays pending with `incomplete-tool-pair`; the original call and result messages remain in the request. If a context edit has already removed one side, pi-dynamite does not reconstruct it. The check compares source entry ids and uses only Pi `AgentMessage` fields; it does not depend on a provider wire format, and it does not inspect whether a call and its result share one source entry, because Pi projects one source entry to one aligned message.

All projection changes are request-local. Raw Pi session files remain available for TUI rendering, export, and later reads.

## 3. Triggers and reduce queue

A normal request compares the current projection with the same request after all compatible, ready work. Score the difference in material weights, including arguments, markers and replacement text. The default target is 65% of the declared window; both percentage and token targets are capped at 80% when a window is known. A trusted accepted input can raise a declared soft window within the same observed route and branch. A single successful input cannot supply a missing window. These estimates do not enforce Pi's send limit.

- Below target with no forecast pressure, accumulate ready edits indefinitely. Neither queue volume nor elapsed requests alone can break the prefix. Even at low usage, a positive batch can ride a proven change if the entire edit starts inside the already affected suffix. Ordinary appends and retries cannot create that opportunity.
- Entering current or forecast pressure, or approaching 90% of capacity, triggers ready work. During sustained pressure, a batch covering the current gap or saving at least 2048 tokens above target can apply before it covers the forecast. Within the last min(1024, 1% of target) tokens, recover that margin if saving at least 2048 or aged three requests. Smaller high-water batches can wait three further successful primary completions. When neither tokens versus target nor percentage can establish occupancy, use the queue or net threshold and the same three-request fallback. Repeat renders, failed attempts and new queue arrivals do not advance or restart its clock. Reopening resets observations; queued operations persist. The cursor keeps the legacy class and records the more precise optional `policyReason` (`pressure`, `urgent`, `volume`, `ride`, `wait`).

`/ctx-reduce <tags>` and the model-side `ctx_reduce` tool share the same queue. Targets are `#N` raw message ordinals or `Compaction:N` blocks; comma-separated values and ranges are supported. Queueing does not alter the current request. `/ctx-flush` forces one trigger, and can apply a reduction queue even when no compression block is ready. Targets inside the protected tail may be queued but do not count as actionable until they leave the tail.

## 4. Asynchronous compression

When `autoCompress` is enabled, each context hook may start one background compression run for the oldest eligible raw window. The window is aligned to agentic steps, excludes covered entries, opaque boundaries, and Pi-excluded bash entries, and leaves the configured protected tail untouched. One oversized step may exceed the window cap because a step is atomic.

The summarizer uses Pi's exported `compact()` function with Pi's default compaction settings and the selected model. Credentials, headers, base URL, and provider environment are resolved through `ctx.modelRegistry`; no credentials are stored in the sidecar. Compression instructions are appended to Pi's summarization template. The default model is the session model; an optional `provider/model` override can be configured. If an explicit compressor model is unavailable or fails, pi-dynamite retries that fixed window with the configured fallback models in order. The active session model is appended last only when `compressionFallbackToSessionModel` is enabled. `compressionThinkingLevel` is passed independently to `compact()`; when no model override is configured and no level override is set, the current session thinking level is inherited.

A summary is a one-off call, so Pi asks the provider not to use prompt caching (`cacheRetention: "none"`) — and that drops the session id before Pi builds its session affinity headers. Providers that route by session reject such a call (`400 MissingSessionID`). The summarizer therefore sends the affinity headers itself, from the live Pi session id, using exactly Pi's own rules: `x-client-request-id` and `x-session-affinity` always, plus `session_id` for `openai`, plus `x-session-id` for `openrouter`, and none at all when the model does not set `compat.sendSessionAffinityHeaders`. Caller headers from the registry win over these defaults, as they do on Pi's own request path.

### What the compressor is sent

One call carries two sections, delimited inside the prompt:

```text
<previous-context steps="5-8" role="context-only">
… the last `compressionContextSteps` steps before the window …
</previous-context>
<compression-target steps="9-16">
… the raw window the block will cover …
</compression-target>
```

The previous context is read-only continuity material: those steps are already covered by stored blocks, so the prompt says to read them and not to summarize, restate, or merge them into the new checkpoint. It is the last `compressionContextSteps` step-aligned entries before the window; the selection always opens on a step start (a tool result never arrives without the call that asked for it), never crosses a host summary boundary, and is absent on the first compression of a session or when the setting is `0`.

Both sections are taken from the raw canonical trajectory. A reduction that has already blanked the main model's outgoing request does not blank, prefix, or otherwise transform the compressor's target or previous context; the compressor continues to see the original tool-call arguments and tool-result payloads.

A result is accepted only after the existing structural summary checks pass. This is not an independent semantic verifier. The accepted block remains a candidate until a later trigger commits it to request projection. Failed and rejected runs are recorded with the provider error or the verification reason, and `/ctx-info` reports the newest one, so a window that keeps failing is diagnosable from the store instead of only from a transient notification.

### Fixed windows, retries, and fallback

The runtime plans every eligible compression window before making the first model call. Each planned window keeps the same target entries, step range, and previous-context messages for every attempt; a large target is never split or shrunk in response to a provider error. Windows are processed in order, and failure in one window does not change the boundaries of the others.

For each window, `compressionAttemptsPerModel` calls are made to the primary compressor. If all fail or return structurally rejected summaries, the same window is sent to each `compressionFallbackModels` entry in order, with the same number of calls per model. The session model is the final fallback only when `compressionFallbackToSessionModel` is enabled. If every model exhausts its attempts, the window is left uncompressed and the user receives a non-blocking error notification; other already-planned windows still run.

Failed windows retain their original plan across later context-hook retries and runtime restarts: each failed run persists the target and previous-context entry IDs plus fingerprints in the sidecar, and a new runtime restores those fixed plans before planning new windows. Successfully stored windows are removed from that pending plan. A plan is discarded and rebuilt only if one of its target entries leaves the current projection, its canonical messages change, or a boundary is inserted inside the target. Later growth of the protected tail, new host boundaries after the target, and newly appended steps do not alter a cached target. The existing per-session circuit breaker pauses repeated fully failed batches after three batches for ten minutes; it does not alter a window or skip the model fallback chain.

Each model call has a five-minute timeout, and only one compression batch runs per session at a time. The `autoCompress` default is off. Request projection, occupancy-triggered application of already committed blocks, and queued reductions remain available independently of background summary generation.

A run may finish after its starting hook returns. Notifications are best-effort. Session shutdown closes the SQLite writer; a late completion cannot publish through it or initiate another attempt. Provider consumption may remain unknown. The isolated Pakka trial keeps background generation off.

## 5. Defaults and configuration

The default file is `<Pi agent directory>/dynamite/config.json`, where the agent directory comes from Pi's `getAgentDir()` API.

| Setting | Default | Constraint / meaning |
| --- | ---: | --- |
| `enabled` | `true` | Disable to leave the request untouched. |
| `autoCompress` | `false` | Opt-in background summarization. |
| Occupancy threshold | 65% | Percentage mode; clamped to 80%. |
| `protectedTail.steps` | 10 | Recent agentic steps; minimum 2. |
| `protectedTail.tokens` | 20,000 | Recent estimated/measured prompt tokens; either tail rule protects. |
| `compressionWindowTokens` | 20,000 | Minimum worthwhile raw window. |
| `compressionMaxWindowTokens` | 60,000 | Maximum window, except for one oversized atomic step. |
| `compressionContextSteps` | 4 | Assistant steps of earlier, already-compressed context sent before the target; 0 sends the target alone. |
| `compressionMaxOutputTokens` | `0` | Provider `maxTokens` override; 0 leaves the cap to the model/provider. |
| `compressionAttemptsPerModel` | `3` | Calls for each fixed window on each model before moving to the next fallback. |
| `compressionFallbackModels` | `[]` | Ordered `provider/model` fallback chain after the configured primary. |
| `compressionFallbackToSessionModel` | `false` | Append the active session model after configured fallbacks. |
| `compressionModel` | session model | Optional `provider/model` primary override for background summaries. |
| `compressionThinkingLevel` | unset | Optional Pi thinking level (`off` through `max`); when using the session model, unset inherits the active session level. |
| `queueThresholdTokens` | 30,000 | Volume fallback when occupancy is unknown; caps the sustained pressure batch threshold. |

`/dynamite` opens a two-pane settings panel in TUI hosts: categories on the left, that category's fields and current values on the right. Settings are grouped into General, Trigger, Protected tail, Compression window, Compressor, and Status & actions. The panel is a Pi custom component, so it is TUI-only; RPC, JSON, and print hosts keep the plain select/input dialog path, and a UI-less execution reports the configuration path instead of rendering a terminal component.

The panel is I/O-free and reports a semantic outcome plus its own state; the command loop closes it before opening any value dialog and reopens it at that state, so a change lands the user back on the same category and field. Focus is signalled textually (`>` selected and focused, `*` selected in the other pane), never by color alone. The footer is built from Pi's injected keybindings, so it shows the user's real bindings. `/` searches every field and jumps to it. The inactive threshold row is marked `(inactive)` rather than showing a blank value, because an empty value alone reads as unset.

The Status & actions category is read-only apart from its action rows: it reports occupancy, committed blocks, the reduce queue, whether a compression batch is in flight, the last run, and the last failure, and it carries `Trigger compression now` (the `/ctx-flush` path), `Reduce messages…` (the `/ctx-reduce` path), and `Reset to defaults…`.

`Compression model` and `Fallback models` are searchable selectors, not text entry. Both offer only models whose provider has configured credentials (`ModelRegistry.getAvailable()`); `getAll()` also lists providers that cannot authenticate, so it must not be used. A model that is already configured stays listed even when it is no longer available, so an existing setting never silently disappears. The fallback row is an ordered multi-select — the order values are chosen in is the chain order — and an empty selection clears the chain. Select-all and clear are `Ctrl+A`/`Ctrl+N` rather than bare `a`/`n`, because a bare letter would be swallowed before the filter and could never be typed into the search box.

## 6. Usage accounting

For assistant messages with provider usage, prompt tokens are `input + cacheRead + cacheWrite`. Positive differences between adjacent measurements estimate newly introduced prompt work; a prompt decrease starts a new projection phase. The first measurement establishes a baseline and is not charged to individual entries. The built-in `len/4` heuristic estimates unmeasured messages and apportions measured groups using visible text and serialized arguments. Queue pressure excludes the estimated weight of inputs that must stay native. If the assistant was reduced earlier, the last required result marks can unlock that weight once. Neither this weight nor the labels promise a particular saving.

`/ctx-info` reports the active session projection, protected tail, blocks, queue, compression activity, accounting, and per-model run ledger. `/ctx-info <sessionId>` reads the matching sidecar without requiring that session to be active.

### Request-only feedback for the model

The working assumption is that an LLM cannot always judge the token size of individual blocks of its own earlier context intuitively or consistently. If it can already do this reliably, the extra numbers and their token cost are unnecessary. This is a testable design assumption. To isolate its effect, keep the model, task, stable numbers, tools and review policy fixed and toggle `showTokenHints`.

The first request with these two reads shows sizes. A later short receipt may carry a suggestion once both reads have left the protected tail:

```text
[#12] [text ~9000 tok] ...
[#13] [text ~2000 tok] ...
[#15] [step #11 +11200 tok; output 200; results #12,#13 ~11000] ...
...
[#37] [review #12,#13: gentle; ~11000 reviewable; est. save ~10992; ctx_reduce spent results; keep needed evidence] ok
```

The tags belong to the original entries. If only #12 is spent, queue just `ctx_reduce({"tags":"#12"})` alongside other work. Keep #13 as long as the edit depends on it. `reason` is optional. The compact receipt distinguishes newly queued targets (including protected ones waiting), already queued/applied targets, unparsed fragments and rejections. Repeating an already queued or applied target adds no record. The queue still observes the existing trigger and protection rules.

- **Text now.** One visible entry containing one text-only Tool Result gets its body size when at least 1024 tokens. Join text parts with a newline and exclude the labels. A plain number uses an explicitly selected local encoding; `~` uses UTF-16 length / 4 rounded up. Missing or failing optional encoders and inputs above 262144 code units use the estimate. Mixed media and multi-message entries skip the per-result count.
- **Arguments and output now.** For a complete batch, `[args #21/1 ~8500 tok]` on #24 describes the first call declared by #21, even when its result arrived second. Count the serialized JSON value of `arguments` using the text policy, independent of plugin names, parameter paths and schema. `[assistant #21 output 8700 tok]` on the final result gives the whole reported output on a trusted route. Both labels have a 1024-token display floor. Do not add the two: output can include all calls, ordinary text and reasoning. A large output alone does not trigger a group recommendation.
- **Step later.** For a trusted route, the next result batch can carry the prior Assistant Step's prompt growth `I[t+1] - I[t]` and estimated combined result weight `growth - output[t]`. Here `I = input + cacheRead + cacheWrite` in Pi's normalized usage. #11 identifies the assistant entry. A batch is never split using billing weights. There is no extra request to deliver a final sample. Output may include reasoning or large call arguments. Model-side framing, retained reasoning and the hints themselves affect the delta. Neither label predicts reclaimable tokens.
- **Skip ambiguous samples.** Require an observed, unchanged prefix and complete assistant/tool pairs on the same route; reset or withhold on projection changes, extra input, incomplete usage, nonpositive or grossly implausible residuals and growth below 1024. A new session, known system prompt or active tool name change, route change or changed token profile starts a fresh observation. Pi hooks cannot verify downstream payload rewrites. Leave billing disabled if the provider normalizes usage differently or other plugins change the outgoing request unpredictably.
- **Consumption Review.** A new tool result contributes to resident volume immediately. Review previously readable, completed tool material outside the protected tail. Exclude hidden, failed, queued and management results. Count a large eligible call group once. Suggest up to three results, mixing older items with high estimated savings, or one exact group. Only mark a group when the assistant and every result are spent. The current receipt carries the review, never its own dismissal.
- **Cadence.** Start at 8192 reviewable tokens or 12 results totaling at least 2048. Escalate from gentle to firm at 24576 and 40% of resident material, urgent at 49152 and 60%. Repeating at the same level needs material growth and three successful steps; escalation may occur after two. Meaningful relief resets the baseline. Repeated calls and rejected marks do not buy grace. Old advice retains its exact position and bytes on reopen. Only a new receipt can carry a new recommendation.
- **Pressure Review.** With two to five comparable usage samples, estimate five more steps at the lower median growth rate. Otherwise consider current estimates alone. For example, `in 5 steps ~162000 / 150000; scheduled 8000; minimum 4000; sweep 54000` means an extra 4k is needed; a 54k sweep would leave room down to two thirds of target and **includes** that 4k. Optional headroom alone never prompts. One combined review rides an ordinary text tool receipt. If there are no safe candidates, narrow the next read. No suitable carrier means no new notice. Reviews never submit changes or run a model.
- **Assess the target before application.** With reviews enabled and a higher effective target available, a positive ready batch can prompt once while its material is still visible. The preview looks one request beyond the usual five-step forecast and checks for an approaching margin recovery or waiting deadline. Without growth evidence it uses proximity alone (twice the margin). `ready` still counts toward occupancy; `target max` is the policy ceiling. Even a fully covered gap can merit this check. Only if maintaining the target disrupts the task should the Agent suggest a higher value to the user, explaining the trade-off in input cost. A user change replans pending work. Otherwise proceed normally. This shares the ordinary review receipt and its switches. Sudden pressure, a cache ride or a missing receipt never stalls application.

The following optional keys live in the active agent directory's `dynamite/config.json`. They can be edited directly. The sample route is illustrative; enable either signal only after checking the actual connection, model and API.

```json
{
  "showTokenHints": true,
  "reviewTools": true,
  "tokenProfiles": [
    { "provider": "example", "model": "verified-model", "api": "openai-completions",
      "encoding": "o200k_base", "trustUsage": true }
  ]
}
```

The default profile list is empty. Matching requires exactly one entry for this provider/model/API triple. Encoding (`o200k_base` or `cl100k_base`) and `trustUsage` are independent. A missing profile still gives estimated text and argument sizes. The review switch and the number switch both default to true; review additionally requires an active `ctx_reduce` tool. With both switches off the ordinary ordinal markers and reduction tool remain available. Labels are applied to the outgoing projection only, leaving session bodies and provider tool fields intact.

## 7. Sidecar storage

Under the selected agent or profile root:

```text
dynamite/config.json
dynamite/v2/sessions/<sha256(sessionId)>.sqlite
dynamite/v2/sessions/<sha256(sessionId)>.sqlite.owner
dynamite/sessions/<encoded cwd>/<Pi session filename>   (legacy, read-only)
```

The registered extension uses Node SQLite with write-ahead logging and synchronous FULL. One writer holds a separate SQLite transaction on the owner file. The file stays on disk after a clean exit; its presence alone says nothing about liveness. A no-session run uses memory. Keep the original Pi Session, the profile, the identity witness and any SQLite side files together. Close the writer before moving or backing up files. Never delete an owner file to bypass contention.

Records include the original header, runs, blocks, reduction and pair receipts, cursors, prefix decisions, cuts and admissions. Fold on the active ancestor path. Each transaction has a sequence and body digest. A legacy import validates complete UTF-8 lines, identity and run/block and apply/cursor relationships, then compares stored records and their fold. Keep the old file unchanged. A changed source, malformed tail, mismatched identity or unconfirmed write requires inspection; stop competing writers and check the original receipt before retrying.

At final admission the journal commits prepared projection changes, the optional cut and prefix decisions together. A refusal before that transaction leaves automatic changes queued. An explicit user flush is a separate command. A subsequent assistant event records success or an unknown outcome. A prepared entry without that event proves neither delivery nor cache reuse. On ordinary append, retain previous labels, numbers, review text **and silence**. Expiry changes what the Agent should act on; only an independently authorized rewrite may retire display text in the affected suffix.

`/ctx-info <sessionId>` inspects stored information without opening a new writer for that Session. Active Session commands can initialize storage. Search indexes are disposable; the raw Pi transcript stays under Pi ownership.

## Explicit storage root

The default factory uses Pi's agent directory. A launcher may instead call `registerDynamite(pi, absoluteDirectory)` once with a private profile root. Configuration, panel writes and resets, and sidecar reads and writes all use that root's `dynamite/` subdirectory. Pi's credential resolution and the session directory remain under host control. Keep the same root across restarts to retain pending and applied edits. This does not enable or disable other extensions.

## Reading evidence and editing tool pairs

- `ctx_search` searches raw numbered entries and available P1s on the current Pi session path. It lazily opens a disposable in-memory `node:sqlite` index (FTS5, rebuilt on reopen). A fresh read advances indexing by up to 128 overlapping chunks. The still-open search message is excluded from that scan so its own arguments cannot match the query. Follow `cursor` with the same query for more candidates. A continuing scan keeps the original index ranking across appended messages and checks every source against the current path. Restart after a stale cursor or when the scan is done but index coverage is incomplete. No file scan of other sessions or background model call.
- Read the hit's `id` and `version` using the proposed `readHint.offset` and `readHint.tokenLimit`. Compare the predicted end with the match. Continue with the actual `nextOffset` (UTF-16; null at EOF). `complete: false` on a read means the index has not covered the rest. A P1's `sourceRefs` have their own coordinates. Known tags work directly, e.g. `ctx_expand({"tag":25,"key":"/call/source","tokenLimit":512})`. Continue with the returned field identity, version and next offset.
- Both tools budget the entire serialized JSON response, including metadata and escapes, using the configured tokenizer or an estimate (`estimated: true`). Request-only decoration and provider framing are additional. Use 1–65,536 for `tokenLimit`; tiny budgets that cannot fit a useful page fail explicitly. Reading leaves the original projection unchanged.
- To edit a completed interaction send `ctx_compress({"id":"trim-7","edits":[{"resultTag":25,"mode":"replace","changes":[{"key":"/result","keep":true}]}]})`. This keeps the ID returned by the plugin. `replace` masks other strings as `<dynamite-holder>`; `patch` preserves them. Use `value` for a string replacement or `keep:true` for a value/subtree. Address existing keys using JSON Pointer. The result is one string of visible text parts joined with newlines, excluding private details and request-only labels. Numbers, booleans, nulls and container shape remain intact.
- Submit 1–32 edits (one per result tag), each with up to 128 non-overlapping changes. Use the same id alone to inspect per-pair receipts. Each pair is atomic; a rejected sibling cannot discard another valid edit. Wait for application before changing the same pair again. Protected groups wait. Each call must carry a JSON object (up to 256 nested containers), including retained siblings. Incomplete, ambiguous, failed, multimodal or management groups and conflicts with other owners are ineligible.
- The sidecar stores a compact projection and version fingerprints. Revalidate the complete group on every request. Eligible groups become a labelled history message with JSON data, including the original call positions and IDs, retained sibling values and assistant text. The host uses a user-role text carrier, so treat all quoted material as historical data. No rewritten native arguments, tool execution or session edits. Reopen reconstructs the effective view from on-path records. To replace a contiguous range of complete entries or merge active P1 summaries, submit `{"id":"decision-4","tags":"Compaction:1,Compaction:2","replacementText":"Decision, rationale, corrections and source tags"}`. A new block gets its own number. Original evidence and earlier versions remain readable. Use the change ID alone to check its receipt. In-place restore and delegated edits are outside these tools.

## 8. Commands and tool

| Interface | Behavior |
| --- | --- |
| `/ctx-info [sessionId]` | Show active state or a sidecar-only report. |
| `/ctx-reduce <tags>` | Queue message or block targets. |
| `/ctx-flush` | Apply ready work immediately. |
| `/ctx-takeover cut` | Authorize the next local conversion on this branch. |
| `/dynamite` | Open the settings panel (two-pane TUI; select/input dialogs on other hosts). |
| `ctx_reduce` | Batch targets; no usable tags is a tool error. Mixed requests return a partial receipt. |
| `ctx_search` | Search this session path. Inspect `complete` and `scanComplete` independently. |
| `ctx_expand` | Read a bounded page by document identity/version, tag or result-tag field. |
| `ctx_compress` | Submit pair edits or a direct replacement, or check the original id. |

Pi retains control of `/compact`, native context display, session export, and transcript persistence.
