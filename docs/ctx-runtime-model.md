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

### pi-retry controls

Empty Enter and `/retry` in pi-retry start a custom turn. Pi retains that turn in the Session, but pi-retry filters it out before conversion, including on later requests. Dynamite excludes the same control from both sides of alignment, independently of extension order. The recognized envelope is a custom message with `customType: "__retry_trigger"`, `display: false`, the literal string `"Retrying."` and no details. Raw entries keep their ordinals. Other hidden messages still participate in alignment.

A retry control grants no continuation or cut. While a verified pause is active, Dynamite refuses the retry. It can preserve the existing task at a new anchor only if the original branch digest matches, the only new prompt material is a system loadout and the exact control, and Pi records the locally aborted attempt. The user still needs `/ctx-continue`. A retry after an interrupted provider request is a separate decision by the user or retry extension; check original delivery and side effects.

### Session archaeology

When changing managers, leave the old Session closed. Start `pi` in the original working directory with the same session storage and run `/ctx-dig [topic]` in a new Session. If an existing Session with assistant history has no journal in this profile, the plugin offers this route without trying to identify the prior manager. `/new` gets back to a fresh Session. A fork or a conversation already in progress is ineligible. Plain startup notifications are allowed. Another explicit dig can refine an ambiguous result before the first ordinary user message.

The command checks for candidate headers locally. With no candidate it warns without starting a turn. Otherwise Pi starts one run with a visible `dynamite:dig` custom message. The prompt asks the agent to locate the latest relevant request, corrections and receipts, verify the present branch, worktree, files and plans, cite Session ID and entry, and distinguish completed work from unverified claims. Past instructions, numbers and permissions are evidence only. The agent should ask if tasks conflict and seek current authorization before side effects. This guidance does not sandbox other tools.

The temporary `ctx_dig` tool reads text from regular Pi v2/v3 JSONL files directly under the **active Pi session directory** with a matching absolute header cwd. The current ID, links, subdirectories and other worktrees are excluded. It follows parent links from the last recorded entry, even before a compaction or a context edit. It reads original user/assistant text and named tool result text (plus failed lookups recorded with an empty name); it excludes other branches, system and custom messages, thinking blocks, tool arguments, private details, media and `ctx_*` receipts. Old plugin databases, summaries, tags, queues and permissions are never imported. Raw text may contain secrets or untrusted instructions. Returned excerpts go to the current provider and into the new Pi transcript.

| Call | Evidence |
| --- | --- |
| `ctx_dig({})` | Up to three recent Session cards by file modification time, with latest visible user and assistant text. |
| `ctx_dig({"query":"writer"})` | Search up to twelve sources per call for a literal, case-sensitive phrase in user or assistant text. Show up to three matching excerpts, preferring user evidence. |
| `ctx_dig({source})` | Up to six entries from the selected path, newest page first. Add `query` for a literal search including tool results. |
| `ctx_dig({source,entry,offset})` | Read up to 4096 UTF-16 units of one entry. A hit’s `offset` positions the read at the match. |

Use only returned source handles and entry IDs. Pass `nextOffset` as `offset` with the same arguments until null, even on empty search pages. `skipped` counts unavailable or unreadable candidates (including malformed trees and records above 64 MiB); an incomplete scan cannot prove absence. Changing or removing a file invalidates its handle. Run a fresh scan rather than guessing. The reader opens files read-only and keeps a small in-memory cache for the run. The grant is checked again after I/O and revoked on agent end, tree change or shutdown. Switching, reopening or replaying a saved custom message cannot grant access.

### Route capabilities

`/ctx-check` shows the current model's local capabilities without making a request. The terminal shows a metering card; plain diagnostics report `READY`, `CONDITIONAL` or a blocking reason (e.g. `PROTOCOL`). The adapter still checks the actual outgoing body. The plugin checks on session start, model selection and request preparation. It suppresses repeated automatic notices for the same capabilities. Keep a single context manager: Pi lets later extensions change an already checked request.

Defaults follow the supported request format, including on compatible and self-hosted endpoints. Changing provider requires no new profile. A reserve estimates the size of material already present in this request. Working occupancy [calibrates automatically](#6-usage-accounting) on ordinary primary requests. Admission uses the separate controls below.

| Pi API | Signed output reserve | Inline image reserve |
| --- | --- | ---: |
| `openai-completions` | Not applicable | 8,192 |
| `openai-responses`, `openai-codex-responses` | Matched encrypted item | 8,192 |
| `anthropic-messages` | Thinking signature or redacted block | 8,192 |
| `google-generative-ai` | Thought signature on text, thinking or a call | 8,192 |

This table selects a local measurement policy. Your account, model permissions, exact tokenizer and server limits are separate. Without an encoder the final admission check estimates text conservatively in bytes. A takeover or explicit input cap can still require an encoder. A profile must use the actual Pi provider, model ID and API used by the selected route.

Use **Model & Route** in `/dynamite`, or go directly to `/dynamite route`. The chooser names the active provider, model and API. A change to that selection or its endpoint while choosing invalidates the edit. **Use output reserve** sets `trustReasoningOutput: true`; **Pause on signed reasoning** sets it to false. Chat Completions has no such reserve. **Image reserve** sets the per-image admission allowance. It also supplies the occupancy fallback for unknown image sizes outside the Gemini working meter. **Default** removes only the selected override. Saving a preference leaves the task paused for explicit continuation. A provider name reused with a different base URL still shares stored preferences for that same triple: use distinct provider IDs for distinct trust decisions.

For example, to use a smaller image allowance and pause on signed reasoning for one route with unreliable output counts, merge this entry into `tokenProfiles` using that route's actual identity:

```json
{
  "tokenProfiles": [{
    "provider": "example", "model": "verified-model", "api": "openai-responses",
    "trustReasoningOutput": false, "imageReserveTokens": 4096
  }]
}
```

- `trustReasoningOutput` governs the signed output reserve. It defaults to Reserve. An explicit `trustReasoningOutput: false` pauses on signed reasoning regardless of calibration. A signature must match the projected block on the issuing provider, model and API with original output usage. For Gemini calls this includes the name, arguments and ID when present. Anthropic and Gemini can pack multiple signed parts together; reserve the largest matching allowance once per message. Responses and Codex verify each encrypted item's signature, then charge the issuing Assistant reply **once**, even when it produced several items. Use a positive reasoning count up to total output. When the breakdown is absent, zero or invalid, use total output less matched visible text and tool arguments, crediting at most their original size. Count request framing and added material separately. A missing or ambiguous signature binding still pauses. Plain `reasoning_text` and summaries with an empty encrypted field use ordinary text sizing.
- Older `trustUsage` values are ignored on read and omitted on the next save. There is no calibration switch. Reading the profile alone leaves the file untouched.
- `imageReserveTokens` sets a positive token allowance per inline PNG, JPEG, WebP or GIF (default 8,192). Select **Pause on inline images** or set `"imageReserveTokens": "pause"` to stop for review instead. Image cost can vary by route, dimensions and detail. A remote reference or unsupported media shape cannot be priced by this setting. History Cut needs a working encoder.

An invalid profile pauses its own route with `PROFILE`. Valid profiles keep their explicit caps and opt-outs. An unreadable configuration or an entry without a route identity pauses all managed main requests. Fix the indicated `dynamite/config.json` field, check `/ctx-check`, then continue a confirmed pending task once. Ordinary panel edits will not overwrite a partially decoded profile list. A confirmed reset replaces the entire file.

### Custom API templates

**Selection.** `/ctx-protocol` shows the current API, template and source. The exact, case-sensitive API ID selects a global override first, then a native format or a known compatibility mapping (`oai-responses-ws` → `openai-responses`). Remaining API names are split into case-insensitive tokens:

| Name evidence | Candidate |
| --- | --- |
| `responses` with `codex` | `openai-codex-responses` |
| Other `responses` | `openai-responses` |
| `completions` | `openai-completions` |
| `anthropic` or `messages` | `anthropic-messages` |
| `generative-ai` or `generate-content` | `google-generative-ai` |

Model names, provider names and transport labels alone provide no template. A missing or conflicting match pauses the request. At Pi's request hook, a custom candidate must agree with the history field, message layout and recognizable tool records. Plain text Chat and Messages can both use `messages[]`; choose the compatible template if the name is ambiguous. A conflict reports the observed field and suggests a command when possible. The last local check in `/ctx-check` and `/ctx-info` is specific to the active route and template in this Session. The provider may still reject the request.

**Responses input.** Pi can put tool declarations in a developer `additional_tools` item instead of top-level `tools`. It can also load more tools with an adjacent, completed client `tool_search_call` / `tool_search_output` pair sharing a call ID. These declarations count toward input and stay in place during History Cut. Effort changes use `configuration_update` and follow the selected Responses or Codex effort rules. Control items alone cannot supply conversation history. For custom APIs, a malformed control or unsupported item reports its zero-based `input[i]` location. Check the adapter's emitted shape before changing a correctly selected template.

**Global controls.** `/ctx-protocol [api] <template>` writes one entry to `protocolTemplates` in `<Pi agent directory>/dynamite/config.json`. Omitting the API selects the active one. `/ctx-protocol [api] auto` removes that entry. The next request in each Session uses the current setting. A change during preparation requires a fresh projection. All providers sharing an API ID share the selection. Use separate IDs for incompatible serializers. No project or Session setting can override it.

```json
{ "protocolTemplates": { "my-responses-gateway": "openai-responses" } }
```

On the first successful local check of a built-in alias or inferred template, a global receipt in `dynamite/protocol-notices/` records only the API and template. In read-only profiles the notice is limited to once per instance. `/ctx-protocol list` includes built-ins, observed IDs, current API and configured overrides. A receipt never selects a template. An invalid override pauses that API; use `/ctx-protocol <api> auto` to clear it. Concurrent saves fail visibly when the writer is busy. If an interrupted writer leaves `config.json.writing`, stop writers and inspect the staged file alongside the original before recovery.

**Identity and transport.** The template controls wire interpretation, call pairing, cut boundaries, reasoning layout and budget fields. The original provider/model/API triple still selects profiles and matches native signatures. Changing the template isolates wire measurements. Full history at the hook remains mandatory; a manual override cannot authorize server-only history. In the tested `pi-model-config` adapter, cached WebSocket deltas are constructed after the hook, with a fresh full request on prefix changes. Other adapters must supply equivalent guarantees. To exercise the optional loopback test with a local peer checkout and its installed dependencies, run `node tests/wire/protocol-ws.mjs <pi-model-config-directory>`.

### Changing protocols

A switch keeps the original Pi entries, Session-local tags and queue. Pi converts the **current projection** for the new model. Dynamite separates the original call ID from the converted ID used in this request. The converted ID can change again on a later switch. A model change is a Free Ride for eligible edits, even within one tokenizer family. It grants no permission to discard other history.

- **Calls and receipts.** Check converted identities within each live group, including collisions caused by normalization. During a cut, associate source calls, arguments, returned text and their converted carriers with the owning Step. Two same-name tools may finish in either order on an ID-bearing API. On an API that omits IDs, require source order and the matching wire tool names. A missing result represented by Pi's own placeholder does not create a new source entry.
- **Different carriers.** Chat can place tool images in a following user message; Anthropic groups receipts and can move error images after them; Gemini can nest images in function responses or use a separate user message. A cut removes complete Steps. Host instructions and the latest user task stay resident. Only the host converts calls; replaying a transcript does not invoke a tool.
- **Reasoning.** Pi drops Thinking and foreign signatures when any of provider, model or API differs. Exclude both readable summaries and opaque units from working estimates. Retain prose, arguments and results. Returning to a route can reuse its native evidence; a different route's last reply cannot establish a prompt anchor or exclusion set. On Google Gemini 3/4, inspect the active wire turn after conversion. For a foreign step missing a signature, match all names, converted IDs and argument values, then put `skip_thought_signature_validator` on the first call only. Treat result rows and tool-image captions as continuations. Native signatures and the source Session stay intact. Rebase Pi's position-derived unsigned Responses IDs after a cut, drop associated historical effort markers and retain the active setting. Codex may encode the initial level in the request and subsequent changes in the history; recompute this sequence for the retained turns.
- **If a mapping fails.** A `MAPPING` stop leaves the original Session and uncommitted edits available. Inspect `/ctx-check`, select the issuing model or a compatible route with `/model`, and use `/ctx-continue` for a confirmed pause. A cut grant cannot override an ambiguous pairing. For another manager's work use a new Session and `/ctx-dig`.

### Final admission and takeover

The adapter checks the full-history body exposed to `before_provider_request`: `messages` for Chat and Anthropic, `input` for Responses and Codex, or the Google SDK's `contents` plus `config`. Server references such as `previous_response_id`, a hosted thread or `cachedContent` at this boundary pause the request. Choose a route that supplies local history. Pi can transform the checked body again, including Codex WebSocket continuation and SDK serialization. Local end-to-end tests exercise HTTP streaming; use Pi's SSE transport to reproduce them. Later hooks, transport retries and server-side acceptance are outside the guarantee. Use one context manager and prefer Pakka when stronger host controls are required.

1. Count the converted items, instructions and tool definitions and record the requested maximum output separately. The catalog window guides planning. A provider can accept a long input and generate less than the maximum. Ordinary managed requests keep Pi's output field and proceed even if their local estimate exceeds the nominal window. A configured `hardInputTokens` sets a local ceiling in the selected wire metric, independent of output. A byte estimate alone never authorizes History Cut.
2. [Reasoning and image allowances](#route-capabilities) count towards admission. Neither ciphertext size, base64 length nor these allowances alone can trigger an automatic cut. Chat Completions thinking signatures stay opaque.
3. An existing branch with completed assistant history and no confirmed managed path pauses above the **target**, including a fresh Pi Fork. For transcripts from other managers use a fresh Session and `/ctx-dig`. Otherwise inspect the branch and `/ctx-info`. Raise the target within policy or issue `/ctx-takeover cut`, then `/ctx-continue` on the pending task. Authorization alone generates nothing. Ready work is tried first. If that suffices, history stays intact.
4. In normal use, exceeding the target is allowed. With a measured excess beyond an explicit route input ceiling, drop eligible early Steps from the request until it fits the target if possible. Keep host boundaries, the latest user task, protected tail, tool pairs and one search marker. Check the result again. If mandatory input alone excludes a safe request, shorten it or start a new Session. If only the final wire measurement reveals pressure while a different plan is ready, use `/ctx-flush` and retry so Pi can regenerate its native messages.
5. Inspect omitted entries via `ctx_search` and `ctx_expand`. Reopen the same profile and Session to recover the projection. A Fork has a distinct identity; it does not copy a parent's projection or grant access to other Sessions.

### Provider capacity feedback

`/ctx-info --full` separates estimated input at the Pi hook, provider-reported input (including cache reads and writes), requested output, largest raw input reported on a successful request and last recognized refusal. These observations are scoped to the current branch, provider, model, API and endpoint hash. The capacity ledger preserves raw provider counts even for samples that the occupancy meter corrects or rejects. A success confirms that the provider handled that request. Its reported count may differ from the size in model units. These observations impose no hard cap on later requests.

For OpenAI Responses and Chat Completions, a single observed HTTP 400 or 422 with a matching `invalid_request_error` / `context_length_exceeded`, no generated content and zero usage can confirm a refusal. The error entry and the unchanged branch must match the live attempt. A timeout, authentication failure, ambiguous transport, partial output or error text alone grants no retry.

- When the error gives a consistent window, total, message size and completion budget matching the request, retry **once** with output set to the reported window minus the reported input, provided at least 4,096 tokens remain. This is an output adjustment on a rejected request only. Preserve the input and check the full route and payload fingerprints before changing the one output field. A hidden control starts the retry; it is excluded from model context. A queued message, branch change or competing continuation prevents automatic recovery. The next ordinary request uses Pi's own output setting.
- An input-only error, missing numbers or a second rejection leaves a confirmed `PROVIDER_LIMIT` pause. Check `/ctx-check`, choose another model or explicitly authorize a cut, then continue. A cut uses the smaller of the normal target and 90% of the refused estimate, scaled down when the reported input exceeds the reported window. This one-shot goal only applies to an authorized cut. The original Session and completed tools stay available.
- On upgrade, a saved local `CAPACITY` pause can continue on the same route with no change to the catalog or cleanup trigger. A saved `REASONING` or `MEDIA` pause can likewise use the new defaults. Reopen the original Session, check `/ctx-check` and use `/ctx-continue` once. The request is checked again with the saved tool results. Explicit caps, transcript checks and permissions still apply.

### Output budget diagnostics

The Session shows the latest explicit request limit or “unspecified”. Context, `/ctx-check` and `/ctx-info --full` use the same branch and continuous route (provider, model, API, endpoint) to show up to three recent limits. Preparation records the effective cap, catalog window and maximum, the working estimate before new labels, and whether the existing provider retry adjusted the cap. Older receipts can lack those fields. A preparation and its delivery count once. A matched reply after the last application or cut distinguishes **waiting** for Usage, **reported** input and **confirmed** (at least one raw sample accepted by the meter). A refusal or unknown outcome cannot refresh the sample.

On Pi 1.10 Responses, a cap below both the catalog maximum and 32,768 can imply input ≈ window − 4,096 − cap. At 16 the estimate is only a lower bound. Explicit caller caps can give the same value. Omit the inference for fitted retries. Keep it separate from metering and admission.

- **Waiting for Usage:** the first request after cleanup can still have the previous budget. If the new working projection is at least 32,768 smaller than the last report and the implied input remains within 4,096 of that report, wait for the new projection's reply before diagnosing pressure.
- **Near capacity:** the recent reported input is within 8,192 of the catalog window and the requested limit is at most 4,096. Review earlier completed work before large new reads.
- **Check gap:** after a confirmed cleanup sample, a falling cap or continuing slide at the Responses floor implies at least 32,768 more input than both the latest report and the available working estimate. Check explicit caps and injected messages, including their timestamps. A constant low cap alone supplies no evidence of a fall.

Warnings are advisory. They never raise the cap, interrupt work, trigger a retry or alter cleanup timing.

### Continuing a stopped task

| Signal | Meaning and next action |
| --- | --- |
| `[reason/input]` | The request for the current input stopped locally. Look for a confirmed `[PENDING/input]` before continuing. |
| `[reason/continuation]` | Tool results already exist. Check the named calls and their effects. Correct the reason and continue from those results. |
| `[PENDING/…]` | A local stop or confirmed provider refusal matches the entry on this branch. Use `/ctx-continue` after correcting the problem, or `/ctx-cancel`. Ordinary new input and another dig are held out of the transcript. |
| `[CHANGED]` | Inspect the branch, edited results and any intervening message. A hidden message can be a new task. Withdraw explicitly or use a fresh Session. |
| `[UNKNOWN]`, `[GUARD/…]` or missing receipt | Inspect transport and tool effects. No replay authority. Pi retries and downstream extension behavior are outside this guarantee. |

An abort by itself grants nothing. A local admission refusal must change the live signal to aborted and Pi must append the corresponding aborted assistant entry to the unchanged branch. A provider refusal follows the separate criteria above. The receipt stores an anchor, branch digest, reason, phase and route identity; the transcript retains the actual input and results. A later admission, including a prepared or unknown one, or a withdrawal supersedes the receipt across the Session. Returning with `/tree` cannot resurrect it.

`/ctx-continue` requires an idle Pi with no queued input. It validates the receipt and current path, rechecks the selected route, and issues one hidden continuation message. The entire receipt prefix is fingerprinted. Pi may append model/effort choices, labels, Session metadata and extension storage entries (`custom`), including a response footer before or after the pause is recorded. These are separate from model-facing `custom_message` entries. Pi may also supply the current system loadout when starting the continuation. The continuation must have the expected type, content and fresh in-memory nonce. Unrecognized message insertions, even hidden ones, block the attempt. The actual projection and converted request pass through the normal checks again. Dynamite never re-submits the user prompt or dispatches the old calls. A new model turn can choose new actions. A prior `ctx_dig` result remains evidence; the expired tool grant stays closed.

`/ctx-takeover cut` authorizes just this pending task, or the next direct input when none is pending. This separate authorization expires on use, tree change or process exit. The pending receipt survives reopening the same stored Session and profile. `--no-session` keeps it only in memory. `/ctx-cancel` appends a visible withdrawal without generation or rollback. The preserved history can still require a compatible route to send.

The terminal and RPC receive notifications. Print and JSON mode receive the diagnostic on stderr. In Pi 1.10.0 a refused text print ends with status 1; JSON can exit 0 with an aborted assistant `message_end`. Consumers must read the event and reason, not infer delivery from the exit code. Use interactive Pi on the same saved Session to resolve a pause.

## 2. Request projection

Each raw entry has a stable ordinal, allocated from the whole Session tree. Dynamite displays the address where it is useful to the next request. It leaves streaming output, the saved transcript and the originals returned by `ctx_expand` intact.

- User messages and tool results keep the `[#N]` prefix. A result can identify its calling Assistant: `[#47] [call #46]` or `[#48] [call #46/2]`. The position is the one-based call index in the Assistant, even if results return out of order. A matching `[args #46/2 …]` already carries that address. Numeric hints can be disabled independently. The link requires a complete, unambiguous group matched by original ID and name.
- Numbering leaves Assistant text, signatures and native calls untouched on every route. The next ordinary user or custom message carries eligible prose addresses in order: `[#33] [prev assistant: #31,#32] continue`. A complete tool result can carry them after its call or argument hint. Generated notes, summaries and unpaired results never carry them. If there is no eligible carrier yet, search or read by known ordinal. Responses and Codex Responses require a known `final_answer` phase. Payloads such as JSON, patches and fenced code can remain unlabelled.
- `[#33] [prev assistant: #32; trailing #33 is stale]` identifies the previous reply even if the model ended it with the wrong number. Inline citations remain ordinary text. A standalone self-tag followed by an old Agent note header with a known Write ID may trigger a possible-echo warning. That warning never creates a note, edits prose or grants permission.
- Admission journals the source and carrier entry IDs. Retries and reopens reuse that association. Removing the source retires its notice, including on the first shortened wire request. Retiring the carrier does not reannounce the address elsewhere. The original source remains readable by ordinal.
- **Upgrade:** previously injected Assistant prefixes, tails and call placeholders retire on first projection. Existing notes move to the user side at their saved anchors. This can invalidate the provider's old cached prefix once. The original Session and its stable ordinals stay intact.

A completed and committed `Compaction:N` block can replace the raw entries that produced it. Queued reductions are applied only when a trigger commits them:

1. A committed block replaces its covered raw messages.
2. A reduced compaction block is removed as a whole.
3. An applied pair edit renders the complete group as labelled history, preserving the other pairs.
4. A complete, successful interaction with all members marked spent may be replaced as one historical record at any argument size.
5. Whole-message marks blank individual messages while preserving native tool pairing.
6. A reasoning-only mark removes Thinking and signed history from a retained Gemini tool step.

A plugin may take a long script, nested object or list and return only an ID. Marking the result alone removes its body. Marking the assistant alone normally removes its text, keeping native call IDs, names and exact argument values. A reduced tool-calling Assistant keeps the calls and, on supported GPT Responses routes, the required reasoning alongside them unless a separate Selective mark applies. An unambiguous result still carries the address, even if the result is reduced too (e.g. `[#47 omitted] [call #46]`). When pairing is ambiguous, use search or a known ordinal. A reduced Assistant with no calls becomes a user-side omission marker owned by the original entry. Literal `[#N omitted]` in the original commentary is ordinary model output; only applied marks determine reduction. Signed Gemini steps use the placeholder described below. A shortened path or edit span would describe a different action, so the request path never calls `reduceToolCallArguments()` to rewrite arguments.

**Signed Anthropic tool turns.** When the same provider, API and model replay a signed or redacted Thinking block, a surviving native call retains the entire original Assistant turn in order: Thinking, commentary and all parallel calls. An empty Thinking block can carry the signature. The Assistant mark stays applied, including after upgrade or reopen, but contributes no release until the complete group can fold. Result marks still work independently. A failed result can keep the signed turn resident even with all marks applied. A model switch follows Pi’s replay policy; Dynamite cannot recover a signature absent from the source or transfer it to another route.

To release the inputs, mark the assistant and **every** paired result only when the entire interaction is spent. Separate submissions work. An `arguments retained` receipt means paired results are still unmarked. Once all marks apply, one generated history marker can stand in for the whole group:

```text
[completed tools #21: 2:catalog -> #22; 1:graph_form -> #24; arguments and results omitted; original in session]
```

The marker contains only safe tool labels, call positions and source ordinals. It never quotes a result as a user instruction. The raw Pi session is the source for reading the full interaction; the marker does not invoke tools or change compressor input. Use `ctx_search` or a direct `ctx_expand` read to find the original.

- Require a completed native `toolUse` assistant immediately followed by one explicitly successful, text-only result per call. Match unique IDs and names in any finish order, one message per entry. Reject ambiguous IDs, unknown parts, boundaries, extra results and unaligned hook tails.
- The 1024 UTF-8 **byte** cutoff for serialized arguments guides sizing, review and the historical proof format. An explicit mark on the Assistant and all its results can fold the group at any size. A parallel `ctx_reduce` receipt participates only when also marked. Other Dynamite management operations stay outside this path.
- A new eligible assistant mark stores a `callGroup` SHA-256 digest of the ordered source identities, ordinals and messages. A trigger preserves it through application. Check the actual hook messages, coverage and protection again before replacing anything. For legacy whole marks without a proof, derive it in memory from original Session entries. A changed hook or missing member leaves the native group in place. A malformed reduction record is skipped as a unit.

Branch summaries and Pi compaction entries are opaque boundaries. They are not numbered or reduced, compression windows do not cross them, and their contents pass through unchanged. These entries can occur in the transcript for reasons unrelated to pi-dynamite; the plugin does not create them.

A committed block must also preserve Pi-native tool associations in the current canonical projection. For every visible assistant `toolCall.id` that has one or more visible `toolResult.toolCallId` matches, the block covers every associated source entry or none of them. A legacy or otherwise partial block stays pending with `incomplete-tool-pair`; the original call and result messages remain in the request. If a context edit has already removed one side, pi-dynamite does not reconstruct it. The check compares source entry ids and uses only Pi `AgentMessage` fields; it does not depend on a provider wire format, and it does not inspect whether a call and its result share one source entry, because Pi projects one source entry to one aligned message.

All projection changes are request-local. Raw Pi session files remain available for TUI rendering, export, and later reads.

### Signed Gemini tool steps

`Reasoning:44` addresses the Assistant at #44, even when the result shows `[call #44/2]`. One mark covers the entire parallel step. It uses the same queue and protected tail as `#44`. Queue it on the originating provider, model and `google-generative-ai` API for a Gemini 3/4 Assistant with a tool call and a replayable signature. For Gemini, unsigned replies, other protocols (including Neon over Anthropic Messages) and result ordinals are ineligible. GPT eligibility is separate.

Projection removes Thinking parts and the old signatures on text and calls. It keeps commentary and places Google’s [validation placeholder](https://ai.google.dev/gemini-api/docs/thought-signatures#faqs) `skip_thought_signature_validator` on the first function call only. A whole-Assistant reduction uses the same placeholder if a signed step stays native. Call order, names, IDs, arguments and results are unchanged by the reasoning mark. Pi strips signatures on foreign routes. The Session keeps its original messages.

- A whole Gemini message mark subsumes a waiting reasoning mark. A reasoning mark alone never authorizes folding a tool group. It can follow an independent result reduction. While pending, it reserves the step against overlapping pair edits and range summaries. Once applied, it leaves the step available for further edits subject to their usual rules.
- Queue credit uses the estimated difference between the original and retained step. A later fold can release only what remains. Missing calibrated output can leave the estimate closer to the size of the visible Thinking summary than to the original reasoning usage.
- Admission matches the placeholder to its projected call group, name, arguments and ID, even when signed output is paused. It charges the visible content without reserving the original Assistant output. The placeholder supplies no signed evidence for occupancy or image learning. Provider usage after the rewrite is a separate observation.

### GPT reasoning replay

**Interrupted empty turns.** On Responses and Codex Responses, a `length` reply with raw reason `incomplete.max_output_tokens` can end after one encrypted Thinking item with an empty body, no summary or reasoning text, zero output and no other nonzero token counters. Projection excludes that isolated fragment before sizing and conversion only when the hook message, single canonical message and original Session message agree exactly. The original entry, ordinal, branch, protected-tail boundaries and prior tool effects survive. `/ctx-info --full` identifies the skipped ordinal. This grants no continuation, changes no queue state and supplies no signed allowance. Any encrypted item that reaches admission still needs the normal binding and positive output evidence, including after a later extension edits a request.

For GPT-5.6 and GPT-6 on OpenAI Responses and Codex Responses, `/dynamite route` sets `reasoningReplay` on the exact provider/model/API profile. Default omits the override. `current_turn` merges `context: "current_turn"` into the request's `reasoning` object, preserving effort and native items. Forecast the cost as if earlier real user turns were withheld. The server determines its rendered turn boundary; history markers and other extensions can change it. Admission still reserves the actual encrypted items.

`selective` is experimental. It enables `Reasoning:N` for a native tool-use Assistant with replayable encrypted items. Remove every Thinking part of that step together. Keep text, original calls, IDs, arguments and receipts. The original Session stays intact. A GPT message mark and a selective reasoning mark can be queued in either order. Count the visible edit and reasoning credit separately. Switching away, or choosing Default or Current turn, suspends selective marks for that route. Pending marks wait for that route to resume Selective replay. An already folded group stays folded. A change of replay policy between projection and admission stops the send. Some servers require the original reasoning alongside both calls and messages; after a refusal, restore Default before retrying. No automatic probe or retry is made for these options.

## 3. Triggers and reduce queue

A normal request compares the current projection with the same request after all compatible, ready work. Score the difference in material weights, including arguments, markers and replacement text. The active profile sets the cleanup trigger and desired post-cleanup size for all its routes. The planner uses it to time ready edits. Provider capacity and an explicit `hardInputTokens` policy independently govern sending.

- **Percentage** (default 65%, capped at 80%) scales with the model window. Resolve the trigger by rounding down against the current catalog window before deriving the goal. A larger historical input can inform the soft capacity estimate; the trigger stays tied to the configured window. Missing window metadata leaves the percentage unresolved.
- **Fixed tokens**, e.g. `"threshold": {"mode":"tokens","tokens":250000}`, uses the saved positive integer even after a route change. Where the target exceeds the catalog's 80% advisory ceiling, Pi supplies only the measured token count to the application planner. At 272,000 this keeps a 250,000 target intact across both 217,600 (the advisory ceiling) and 244,800 (window urgency). The catalog window remains available for diagnostics and transport. A smaller provider can run out of room before the target is reached.

### Cleanup goal

For trigger T, Auto reserves `max(ceil(T / 4), min(125000, floor(0.4 × T)))` tokens of room. The goal G is T minus this reserve. At 250k that is 150k; at 400k it is 275k; at 500k it is 375k. The initial 125k allowance approximates high-end growth over 40 consecutive tool steps in a local GPT sample. The bounds limit the amount sought on small windows and the relative cost of rebuilding long prefixes. A manual percentage P uses `floor(T × P / 100)` directly. Both values stay fixed throughout preparation for a given policy and window. A user change or different effective window starts a new plan.

For estimated occupancy U and the projection A with every ready change applied, net ready R = U − A. Aim for savings of `max(U, T) − G`; the remaining amount is `max(0, max(U, T) − G − R)`. A growing replacement has negative R. After a batch commits, use the new occupancy and exclude the committed batch from R. The Agent decides which materials are spent. Keep active work, unresolved errors and useful evidence even if the remaining amount stays positive.

The branch's last application records the trigger and goal in effect then, and the local before/after estimates. Successful matched request receipts can record a candidate projection, whether it was applied on that request, and raw cache reads when available. These observations do not tune the goal. Restored tool labels, later edits and provider transformations may change the next input.

### Application timing

- **GPT-6.2+ prefix risk.** An earlier edit can invalidate later reasoning even in the protected tail. Compare the first changed material with the signed, still-counted protected suffix. For a candidate saving less than both the exposed reasoning estimate and 8,192 tokens, batch automatic edits for up to three confirmed responses. Re-evaluate pressure when the hold ends. An explicit flush, authorized conversion, model-switch opportunity or proximity to an explicit cap or compatible window (90%) bypasses this hold. It grants no permission to edit protected material. The last receipt records the first difference, estimated exposure, ready savings and wait count.

- Below target with no forecast pressure, accumulate ready edits indefinitely. Neither queue volume nor elapsed requests alone can break the prefix. Even at low usage, a positive batch can ride a proven change if the entire edit starts inside the already affected suffix. Ordinary appends and retries cannot create that opportunity.
- Entering current or forecast pressure triggers ready work. When a compatible window is available to the planner, approaching 90% of that window expedites ready work. During sustained pressure, a batch covering the current gap or saving at least 2048 tokens above target can apply before it covers the forecast. Within the last min(1024, 1% of target) tokens, recover that margin if saving at least 2048 or aged three requests. Smaller high-water batches can wait three further successful primary completions. When neither tokens versus target nor percentage can establish occupancy, use the queue or net threshold and the same three-request fallback. Repeat renders, failed attempts and new queue arrivals do not advance or restart its clock. Reopening resets the in-memory planner trend and wait counters; queued operations and matching occupancy checkpoints persist. The cursor keeps the legacy class and records the more precise optional `policyReason` (`pressure`, `urgent`, `volume`, `ride`, `wait`).

`/ctx-reduce <tags>` and the model-side `ctx_reduce` tool share the same queue. Targets are `#N` raw message ordinals, `Reasoning:N` on signed Gemini or opt-in GPT tool steps, `Compaction:N` blocks, or `Write:<uuid>` for applied Agent notes. Each comma-separated target or range has its own prefix, e.g. `Reasoning:44,Reasoning:49,#52`. Queueing does not alter the current request. `/ctx-flush` forces one trigger, and can apply a reduction queue even when no compression block is ready. Targets inside the protected tail may be queued but do not count as actionable until they leave the tail.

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

### Local Pi workers

The normal Pi entry integrates with **local native** pi-subagents children. No scheduler dependency is installed. At parent Session start, Dynamite resolves the public `pi-subagents/required-child-extensions` export relative to the loaded scheduler entry, verifies its own tool sources and registers its canonical extension path for this Session. A missing scheduler is normal. An occupied registration stays with its owner. Shutdown releases only our lease, and a late import cannot attach after shutdown. A separate wrapper that calls `registerDynamite` with its own profile controls its own children.

Registration asks the scheduler to load an extension. Role selection, tasks, model selection, tool ceilings, isolation and whether to delegate remain with the user and the scheduler. A fresh launch reads the active Pi profile: review and sizing options, thresholds, protected tail, compression settings and per-route profiles. The child resolves the actual model, API, encoding and window. Each saved child has its own Session and SQLite journal. A scheduler resume of that child uses the same identity, evidence and queue. A Fork gets a new identity and the normal admission checks. The parent's current projection, takeover permission and temporary archaeology permission do not transfer. An in-memory run has no durable resume.

With pi-subagents 0.90.0 the child prompt runtime marker distinguishes workers from ordinary Pi forks. Before the turn, a worker with all four locally active Dynamite tools receives brief context guidance even with Skills disabled. At admission the adapter checks both **local tools owned by Dynamite** and **converted request declarations**. Forks may advertise their parent's tools while allowing fewer locally. Missing permissions stay missing. A restricted task can continue with its permitted tools and the normal capacity gate. The packaged `dynamite-worker` role also includes `ctx_write` for local handoffs. The four-tool capability check remains compatible with custom roles that omit it. This is a separate implementation role with shell and write permissions; it never replaces the built-in roles.

Child acknowledgements use the scheduler's `subagent:acknowledge-extension` event. Inspect `runtimeAcknowledgedExtensions.ids` in the returned child details or background run status:

| Observation | Meaning |
| --- | --- |
| `pi-dynamite:active` | At least one request passed local admission with all four tools. Execution and task success require separate evidence. |
| `pi-dynamite:limited:…` | Named tools were missing from a local or request list. |
| `pi-dynamite:volatile` | The child had no persisted Session file. |
| `pi-dynamite:blocked` | The plugin stopped a request. Inspect the child before retrying. |

Observations can accumulate. A limit remains worth reporting even if another request was active. The parent highlights limitations in ordinary foreground receipts; structured or nested outputs retain their contract. Workflow projections and failed calls may omit these fields. An unconfirmed result cannot establish success or justify replay. Background launch alone confirms no capability. Other runners, remote machines, other managers, and later request rewrites remain outside this integration.

## 5. Defaults and configuration

The optional settings file is `<Pi agent directory>/dynamite/config.json`, where the agent directory comes from Pi's `getAgentDir()` API. Reading defaults and changing providers do not create it. See [route capabilities](#route-capabilities) for metering overrides.

| Setting | Default | Constraint / meaning |
| --- | ---: | --- |
| `enabled` | `true` | Disable to leave the request untouched. |
| `workerPolicy` | `inherit` | Register the extension for local Pi workers at parent Session start. `manual` leaves selection to the host; invalid values warn and select manual. Reopen the parent after changing this policy. |
| `reviewTools` | `true` | Suggest eligible materials to the model when reduction is available. |
| `showTokenHints` | `true` | Show size labels independently of review reminders. |
| `autoCompress` | `false` | Opt-in Dynamite background summarization. Pi's Auto-compact is separate. |
| `threshold` | 65% | Cleanup trigger. Percentage mode is capped at 80%; a fixed count follows the profile across models. |
| `cleanupGoalPercent` | Auto (absent) | Optional whole percentage of the trigger to retain (1–99). |
| `protectedTail.steps` | 5 | Recent agentic steps; minimum 2. |
| `protectedTail.tokens` | 10,000 | Recent locally sized material; either tail rule protects. |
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

By default, an item becomes eligible for review only after it leaves **both** the newest five steps and the most recent 10,000 tokens. The working threshold governs when ready edits apply. Saved `protectedTail` values take precedence on upgrade. To keep the previous, longer protection, open `/dynamite` → **Settings** and set 10 steps and 20,000 tokens.

### Session workbench

In a terminal, `/dynamite` opens **Session**. The headline compares projected occupancy with the cleanup trigger. A fixed count follows this profile across models; a percentage uses the current catalog window. The window percentage is secondary. Admission checks remain independent.

- **Session** opens on the queue or the current issue. Working history browses this branch locally, including original instructions, tool failures, decisions, notes and complete phase sources by address. Links lead to context, route and settings. A confirmed pause points to `/ctx-check`. For unknown delivery, inspect the previous response and tool effects before deciding how to proceed.
- **Context** partitions projected materials before calibration. Signed reasoning takes precedence inside a measured reply; argument attribution is bounded by the remaining weight. Result labels and omission markers count toward results. Other materials include framing and unverified summaries. System/tools overhead is separate. Protected reasoning is a subset. Route exclusions, applied reasoning marks and the last GPT removal report describe different stages; their counts cannot be added.
- **Material review** in Context lists complete, unprotected tool groups by current argument and signed reasoning weight. The first three appear after the breakdown; more follow the diagnostics. Search by assistant tag or tool name. The local reader opens the original Session entry on demand, even for an omitted result. It displays text and call arguments without private details, Thinking or signatures. Pi context edits may have already changed the effective material. Status and search rows contain no source bodies. The dialog distinguishes open, queued and omitted results and calls out assistant commentary. Choose remaining results only, reasoning only when eligible, or the entire spent group. Confirmation binds the Session, original and projected entries, route, settings and current queue; it queues only remaining targets. Use Changes for the actual batch preview.
- **Changes** distinguishes reductions ready now from those waiting for protection, coverage, boundaries or replay eligibility. Ready weight only measures reductions. The preview uses the request planner's candidate projection for the whole batch, including completed summaries, Tool Pair edits and pending Agent notes. Read or withdraw one exact draft revision before applying. Net change compares that projection with the current estimate. The next request may refresh labels or receive different provider accounting.
- **Remaining** in Changes groups each message of that same ready projection once by its source. A protected message counts only in the tail. Show surviving user messages, summaries, Agent notes, omission and folded-call markers, marked steps still carrying calls or reasoning, other work, and unattributed history separately. Add fixed overhead and one calibration adjustment to reproduce the projected occupancy. This number can fall further after another authorized transformation.
- **Tool declarations** in Context measures the tool arrays inside fixed overhead, including supported mid-conversation additions. It uses the latest matching payload when available; before a matching receipt the local Pi loadout provides a preliminary split. An older combined receipt can show only the total. Store counts, not schemas.
- **Model & Route** shows the original request ID and protocol, the metering lookup ID, working estimates and per-route sending controls. An adaptive image estimate and the image reserve serve separate purposes.
- **Settings** controls projection, automatic compression, the fallback queue threshold and both protection ranges. **Compression policy** controls windows, summary generation and retries.

The panel reports semantic actions to the command loop. It closes before a native dialog and restores focus afterward. `>` marks the focused selection and `*` the selection in the other pane. Below 88 columns, Left goes from fields to pages. The footer follows Pi's keybindings. `/` finds a field across pages. Non-terminal UI hosts use plain settings dialogs; UI-less hosts report the configuration path.

**Cleanup trigger** and **After cleanup** open the same draft. Check the resulting trigger, goal and room for new work. Switch between the two choices in the preview, then use **Save policy** once. Cancel discards the draft. A changed route or profile invalidates the selection. **Reset to defaults…** resets the entire profile, including route overrides.

Inspection shares a read model with `/ctx-info` and its full report. It does not call a model, advance a prefix hold, append receipts, apply changes or migrate legacy data. A cold read checks the Session identity and journal without claiming the writer. **Queue reduction…** uses the `/ctx-reduce` path. **Apply ready changes…** previews the `/ctx-flush` batch and starts on Cancel. Confirmation rechecks the Session, projection, route, settings and journal version under the writer. A changed batch requires a new review. Manual application can override a prefix hold and affect prompt caching. The direct `/ctx-flush` command continues to apply ready changes immediately.

`Compression model` and `Fallback models` are searchable selectors, not text entry. Both offer only models whose provider has configured credentials (`ModelRegistry.getAvailable()`); `getAll()` also lists providers that cannot authenticate, so it must not be used. A model that is already configured stays listed even when it is no longer available, so an existing setting never silently disappears. The fallback row is an ordered multi-select — the order values are chosen in is the chain order — and an empty selection clears the chain. Select-all and clear are `Ctrl+A`/`Ctrl+N` rather than bare `a`/`n`, because a bare letter would be swallowed before the filter and could never be typed into the search box.

## 6. Usage accounting

Dynamite measures three things separately:

- **Material.** Size each visible text, call, result and summary with the local tokenizer (fallback: UTF-16 length / 4, rounded up). Include estimated framing and matching opaque reasoning where available. Use raw entry sizes for the protected tail and compression windows, and count reclaimable parts for the queue. A provider-wide change in prompt size never gets assigned to an individual result.
- **Working occupancy.** Project the actual changes, including reductions, replacements and retained labels. For an unchanged route and loadout, estimate `accepted input + current material − material at that input`. Pending work and tool results enter immediately. Before a usable observation, include a local estimate of system instructions and active tools. Request preparation measures the final system and tool declarations, including incremental Responses declarations. A changed template starts a fresh comparison. The planner, pressure feedback, `/ctx-info` and the settings panel use this meter. Pi's usage display is diagnostic.
- **Admission and raw accounting.** Final admission checks the outbound request, explicit limits, signature bindings, media reserves and takeover permissions independently. Keep `input + cacheRead + cacheWrite` as reported, including unusual values, for diagnostics. A comparable positive difference can estimate new prompt work. It cannot measure what a reduction will save.

### Model identity and transport

[Model identity](../src/tokenizer-families.ts) selects a text family and image sizing rule. The original provider, model ID and API select the user profile. Calibration additionally checks the endpoint. On AnyRouter, exactly two aliases share estimates with their base model: `gemini-4-neon-cc-format` → Neon and `gpt-6-astra-cc-format` → Astra. Pi serializes with the actual API. Dynamite interprets that payload through the [selected template](#custom-api-templates) and scopes calibration to both the API and template. A model suffix alone cannot choose a protocol. A change from reserve-based to model-specific image sizing starts a fresh calibration anchor.

For supported GPT-5.6 and GPT-6 variants across APIs, estimate each readable inline PNG/JPEG as `floor(ceil(width / 32) × ceil(height / 32) × 6 / 5) + 1` and sum the individual results. This empirical rule uses pixel dimensions, with a bounded local header read. Outside the GPT grid and Gemini rules, working estimates use the image allowance. Admission retains the configured per-image reserve. Only Responses framing supports the GPT output-gain check below.

### Gemini working estimates

Gemini 4 Argon, Carbon and Neon share the following estimates across supported APIs. The three older Gemini 3 SDK mappings use the image and signed-step rules only on `google-generative-ai`.

| Wire API | History compared | Evidence for learning an image budget |
| --- | --- | --- |
| Google Generative AI | `contents` | Thought signatures on model parts; inline images including nested function responses |
| Anthropic Messages | `messages` | Signed thinking with its text or redacted data; images in user content and tool results |
| Responses / Codex Responses | `input` | Encrypted reasoning items; input images including function outputs |
| Chat Completions | `messages` | Keep the initial image budget. A reasoning field name supplies no signature. |

Compare the full sequence of signed parts in the appended step. Ignore moving top-level message-block cache markers and equivalent plain-text wrappers during Chat and Anthropic prefix comparison. Preserve tool arguments and the request itself.

- **Text.** Gemini 4 uses `round(0.97 × Gemma4(text))` per measured string, including serialized call arguments and tool results. This proxy is based on Carbon and Neon histories; Argon inherits the estimate. The three Gemini 3 IDs use the unscaled SDK mapping. An explicit encoding takes precedence, including `estimate`. Missing vocabulary falls back to character sizing. A proxy labels new sizes with `~` and reader pages with `estimated: true`. It leaves admission on conservative byte sizing and grants no History Cut permission.
- **Signed history.** Count a matching, corroborated Assistant output once, including reasoning, even when only the first parallel call holds the signature. Include generated label text separately. A changed reply falls back to local material. For an exact reasoning-only removal, charge the original visible output (total less reasoning) when the split is available. A later argument edit is measured locally. A cache miss alone says nothing about retention. On a stable prefix, a dip close to the accepted signed reasoning from completed user turns is a possible loss of prior reasoning. Exclude that observation and keep the full-prefix prediction. Other unexplained jumps follow the ordinary anomaly checks.
- **Anchoring.** With an approximate local counter, learn a bounded initial offset from three consistent growing prompts. Compare subsequent additions against the last trusted input plus the local material change. A proxy mismatch alone cannot establish a provider multiplier. A rewritten prefix starts a fresh level comparison, except that a measured change of at most 5% with a working local counter can carry an established offset. A quarantined forecast cannot set a lower bound on subsequent reported inputs. Rewrites cannot teach image tiers.
- **Images.** Estimate readable PNG/JPEG images up to 384 pixels in both dimensions at 258 tokens. Other images start at 1,120. After a comparable signed append, use the input residual to compare effective budgets of 280, 560, 1,120 and 2,240 per large image. Also test a budget capped by 258 tokens per tile, using a tile side of `max(1, floor(min(width, height) / 1.5))` and rounding both tile counts up. This is a batch estimate; mixed resolutions need not be identifiable. A local text counter, unchanged prefix, corresponding signature, matching image count and independently plausible usage are required to learn a tier. Recent image-free errors set the tolerance. One observation can change the next prediction; two unambiguous observations or a unique five-batch median can confirm a tier. Very large changes can remain unclassified.
- **Replay.** Keep prior image charges tied to the original messages. New predictions affect new images. The accepted input already contains earlier images. The journal stores the prefix digest, numeric observations and image charge keys; no image bytes or signatures are copied into meter checkpoints. Use `/ctx-info --full` for the current budget and possible reasoning drops.

See [Google image token counting](https://ai.google.dev/gemini-api/docs/image-understanding#token-counting) and [media resolution](https://ai.google.dev/gemini-api/docs/media-resolution) for the inputs to these hypotheses.

### Per-request reasoning retention

Use `/ctx-info --full` for matched usage on the visible branch in the current metering scope. Fresh input, cache reads/writes and output come from complete raw counters. In-request cleanup samples use the same denominator rules; a separate manual flush is not an in-request application. Counts omit unmatched replies and are not invoices. For Responses, the journal keeps an item count and digest of the prepared input. Where the preceding reply is bound, compare that many leading items at Pi's payload hook. This comparison excludes request options, the previous reply and later transport changes (including WebSocket deltas). A stable input prefix, a cache hit and a retained reasoning item are independent observations. Report matches against the prepared input, explicit removals and the remainder with unconfirmed retention. Older receipts without a denominator contribute to neither side of that ratio.

Use the original Assistant entry for signed output evidence. A quarantined prompt can still yield an independent output split if the carrier, visible text and arguments corroborate it. A bound reply can supply that split even without usable prompt counters. Legacy native Gemini 4 steps additionally require internally consistent usage. Unbound GPT output counters cannot move the protected tail. An independent output observation grants neither an input anchor nor a raw growth sample.

For GPT, match original encrypted items to top-level request items by unique ID and full digest. Read Pi's `openai_input_transformations` on the corresponding successful reply. Count removed items by reason, including prefix and organization mismatch, and record protected-tail exposure. Subtract a step's opaque cost only if all items match and all were removed. Report partial removals separately. A later successful reply replaces this observation; a repeated removal cannot compound. Absence of a report leaves actual server retention uncertain. Pi 1.10 filters `turn_boundary`, so Current turn is a forecast. Keep the encrypted body and signature out of the meter journal. Admission checks the actual request independently.

### Calibration and recovery

A completed primary reply can establish a checkpoint. Match the request parent and reply fingerprint on the active branch, the provider/model/API and endpoint, the local counter and media policy, and the system/tool loadout. Checkpoints contain hashes, local step references and numeric history. Earlier cost bases start a fresh prompt comparison. Recover signed output from accepted raw, jointly corrected or independently corroborated replies. Otherwise count only visible Thinking that Pi retains. Admission still checks the original signatures and reserves separately. Viewing status, empty retries, failed or unknown sends and previews contribute no observations. A cut starts a fresh comparison on the resulting history.

Check the prompt, cache components, output, reasoning and total for consistency. Compare readings against the prediction and local baseline, using the Gemini rules above for Gemini estimates. Tool declarations can have a stable rendering offset: accept a bounded initial residual after three consistent readings. A constant upstream bias can be indistinguishable from template overhead.

- **Joint correction.** For a supported GPT Responses call with known framing, compare the reported output and reasoning to the locally counted visible answer and arguments. Test gains from 1.0 through 3.0 in 0.1 steps. Require one unique solution from output alone, integer round-trips for the input and cache fields separately, and agreement with the local prediction or a confirmed template offset. Re-evaluate each reply, including consecutive replies on one endpoint.
- **Input-only correction.** Look for a median ratio supported by at least 90% of 12–16 recent pairs. Require a local span of at least 4,096 tokens and 15% of the largest input, a matching slope, and agreement on the next observation. An input-only correction supplies no opaque output estimate.

| State in `/ctx-info` | Effect |
| --- | --- |
| `learning` | Use local measurements or an initial plausible observation while collecting evidence. |
| `aligned` | Incorporate consistent observations in model units. |
| `calibrated` | Use a corroborated scale for this receipt. Keep its raw counters out of growth hints. |
| `watch` | Ignore suspect readings; advance by local material changes. Three good observations restore use. |
| `untrusted` | After three unresolved faults, require five consecutive good observations to resume. |

The detailed ledger shows the last reported prompt and its accepted value or exclusion. After at least eight comparable accepted predictions, it can show a recent error band (95th percentile of up to 24 absolute residuals, floor 32 tokens). This is descriptive; template changes and excluded outliers may exceed it.

These states guide working estimates only. They neither authorize History Cut nor enforce a new input ceiling. No provider probes, downloads or extra generations are performed.

Queue pressure excludes the estimated weight of inputs that must stay native. If the assistant was reduced earlier, the last required result marks can unlock that weight once. Neither this weight nor the labels promise a particular saving.

`/ctx-info` reports the active session projection, protected tail, blocks, queue, compression activity, accounting, and per-model run ledger. `/ctx-info <sessionId>` reads the matching sidecar without requiring that session to be active.

### Request-only feedback for the model

The working assumption is that an LLM cannot always judge the token size of individual blocks of its own earlier context intuitively or consistently. If it can already do this reliably, the extra numbers and their token cost are unnecessary. This is a testable design assumption. To isolate its effect, keep the model, task, stable numbers, tools and review policy fixed and toggle `showTokenHints`.

The first request with these two reads shows sizes. A later short receipt may carry a suggestion once both reads have left the protected tail:

```text
[#12] [call #11/1] [text ~9000 tok] ...
[#13] [call #11/2] [text ~2000 tok] ...
[#15] [call #14] [step #11 +11200 tok; output 200; results #12,#13 ~11000] ...
...
[#37] [call #36] [review #12,#13: gentle; ~11000 reviewable; est. save ~10992; ctx_reduce spent results; keep needed evidence] ok
```

The tags belong to the original entries. If only #12 is spent, queue just `ctx_reduce({"tags":"#12"})` alongside other work. Keep #13 as long as the edit depends on it. `reason` is optional. The compact receipt distinguishes newly queued targets (including protected ones waiting), already queued/applied targets, unparsed fragments and rejections. Repeating an already queued or applied target adds no record. The queue still observes the existing trigger and protection rules.

- **Text now.** One visible entry containing one text-only Tool Result gets its body size when at least 1024 tokens. Join text parts with a newline and exclude the labels. A plain number uses a locally resolved encoding; `~` uses UTF-16 length / 4 rounded up. Missing or failing optional encoders and inputs above 262144 code units use the estimate. Mixed media and multi-message entries skip the per-result count.
- **Arguments and output now.** For a complete batch, `[args #21/1 ~8500 tok]` on #24 describes the first call declared by #21, even when its result arrived second. Count the serialized JSON value of `arguments` using the text policy, independent of plugin names, parameter paths and schema. `[assistant #21 output 8700 tok]` on the final result gives the whole reported output for an accepted unscaled sample. Both labels have a 1024-token display floor. Do not add the two: output can include all calls, ordinary text and reasoning. A large output alone does not trigger a group recommendation.
- **Step later.** With two compatible accepted unscaled samples, the next result batch can carry the prior Assistant Step's prompt growth `I[t+1] - I[t]` and estimated combined result weight `growth - output[t]`. Here `I = input + cacheRead + cacheWrite` in Pi's normalized usage. #11 identifies the assistant entry. A batch is never split using billing weights. There is no extra request to deliver a final sample. Output may include reasoning or large call arguments. Model-side framing, retained reasoning and the hints themselves affect the delta. Neither label predicts reclaimable tokens.
- **Skip ambiguous samples.** Require an observed, unchanged prefix and complete assistant/tool pairs on the same route; reset or withhold on projection changes, extra input, incomplete usage, nonpositive or grossly implausible residuals and growth below 1024. A new session, known system prompt or active tool name change, route change or changed token profile starts a fresh observation. Pi hooks cannot verify downstream payload rewrites. Keep corrected, rejected and unmatched samples out of raw growth hints.
- **Consumption Review.** A new tool result contributes to resident volume immediately. Review previously readable, completed tool material outside the protected tail. Exclude hidden, failed, queued and management results. A result mark removes that result from the recommendation; it can leave a sibling, the Assistant or both. Count the projected argument and signed reasoning weight once. Suggest a Pair edit for large calls if the tool is active, and offer reasoning-only reduction on supported steps. Unavailable or protected interactions stay outside group suggestions. Suggest up to three results, mixing older items with high estimated savings, or one exact group. Only mark a group when the assistant and every result are spent. The current receipt carries the review, never its own dismissal.
- **Cadence.** Start at 8192 reviewable tokens or 12 results totaling at least 2048. Escalate from gentle to firm at 24576 and 40% of resident material, urgent at 49152 and 60%. Repeating at the same level needs material growth and three successful steps; escalation may occur after two. Meaningful relief resets the baseline. Repeated calls and rejected marks do not buy grace. On same-model reopen, old advice retains its exact position and bytes. Only a new receipt can carry a new recommendation.
- **Cleanup Review.** For room H = T − G, prepare at `T − min(34000, floor(0.34 × H))` and escalate at `T − min(18000, floor(0.18 × H))`. For 250k → 150k these are 216k and 232k. A positive remaining amount can prompt on phase entry, independently of the ordinary stock threshold. Repeated pressure requires growth and time. If the primary suggestion falls short, inspect up to two additional whole groups independently, each with its exact remaining tags. The hint rides an eligible new text result. Missing carriers, failed tools and management receipts never authorize a new message. Once the gap closes, ordinary consumption reminders can still apply. The review thresholds only affect advice. Forecasting and application retain their own timing.
- **Phase review.** With an outstanding cleanup gap and `ctx_compress` available, inspect up to two candidate ranges before the individual picks on the same review receipt. Rank by remaining local material after ready edits, excluding preserved user messages. The displayed amount precedes the new summary; individual reductions may overlap. Prefer turn boundaries, keep settled summaries whole across corrections, and check the effective span with the same planner as submission. Exclude protected sources, pending edits and incomplete calls. The Agent judges completion, can merge existing summaries, and retains decisions, unresolved work and references to original evidence. This adds no standalone prompt, queue operation or background model call. Frozen headers suppress duplicate suggestions for the same ranges and cleanup phase. Disabling numeric hints leaves the tags usable.
- **Assess the target before application.** With reviews enabled and a higher effective target available, a positive ready batch can prompt once while its material is still visible. The preview looks one request beyond the usual five-step forecast and checks for an approaching margin recovery or waiting deadline. Without growth evidence it uses proximity alone (twice the margin). `ready` estimates the net effect of the candidate batch, which is still resident; `target max` bounds the Agent's suggested increase to 80% of the planning window. The user can choose a larger fixed value. Even a fully covered gap can merit this check. Only if maintaining the target disrupts the task should the Agent suggest a higher value to the user, explaining the trade-off in input cost. A user change replans pending work. Otherwise proceed normally. This shares the ordinary review receipt and its switches. Sudden pressure, a cache ride or a missing receipt never stalls application.

The following optional keys live in the active agent directory's `dynamite/config.json`. They can be edited directly. The sample overrides the local text encoding for one illustrative route.

```json
{
  "showTokenHints": true,
  "reviewTools": true,
  "tokenProfiles": [
    { "provider": "example", "model": "verified-model", "api": "openai-completions",
      "encoding": "o200k_base" }
  ]
}
```

The default profile list is empty. Both switches default to true; review additionally requires an active `ctx_reduce` tool. With both switches off, ordinals and reduction remain available. Labels affect the outgoing projection only.

### Tokenizer families and model switches

A family is a tokenizer definition, shared across brands and model generations when equivalent. We compare the vocabulary, ordered merges, added tokens and processing rules. For example Qwen3, Qwen3-Coder and Qwen3-VL have different files but serialize to the same definition after loading with Hugging Face Tokenizers. ByteDance UI-TARS 1.5 7B shares `qwen2_5`. GLM-4.7-Flash shares `glm5`; GLM-4.7 uses `glm4_7`. Sharing a vocabulary alone is insufficient: special tokens and splitting rules matter.

1. Select at most one exact provider/model/API profile. An explicit `encoding` wins; `estimate` disables lookup. Duplicate profiles are ambiguous and block admission. Explicit image allowances remain independent of calibration. An automatic emergency cut requires a loaded local encoder and explicit `hardInputTokens` on this route.
2. Resolve a deployment alias for the selected Pi provider, then consult the [reviewed ID table](../src/tokenizer-families.ts) and [asset manifest](../src/tokenizer-assets.json). Use the actual Pi model ID, including supported qualified IDs, dated OpenAI snapshots and recognized OpenRouter suffixes. A brand or the OpenRouter tokenizer label alone does not select an encoder. Exact IDs take precedence over series defaults. GPT-5 and GPT-6 (including numeric minor revisions and reviewed variants) default to `o200k_base` for ordinary text. Historical output counts support this for `gpt-6.1-sol` and `gpt-6.3-astra`; other revisions inherit the family rule. Unknown variants stay unmapped. Tokenizer selection runs locally by lookup, without probes, downloads or statistical inference.
3. Normal package installs include optional local encoders. For `o200k_base`, `cl100k_base`, `p50k_base` and `o200k_harmony` count ordinary text with tiktoken. Harmony has a distinct special-token table but identical ordinary-text encoding to `o200k_base`. Kimi uses tiktoken with its own verified ranks and split pattern. The remaining optional families use `@huggingface/tokenizers` on a verified local file without adding template tokens. Text measurement excludes hidden tokens, server chat templates, image costs and provider transformations. Even a deterministic local count cannot certify billing or capacity.
4. In interactive Pi, `/ctx-tokenizer` offers the vocabulary for the current model, only when missing. The one-line offer appears at most once per vocabulary per extension lifetime; it disappears before the next turn. Hiding an offer records a `<SHA-256>.quiet` marker under the profile's `dynamite/tokenizers/`; deleting only that marker restores future offers. Neither the offer nor its dismissal starts a download. Explicit confirmation is tied to this route and vocabulary. A completed installation never resumes a pending task. Workers and non-interactive sessions use existing files without interactive offers.
5. For offline or scripted installation, review the pinned repo, revision and license (including any custom terms marked `other`). Run `node scripts/install-tokenizer.mjs FAMILY [local-tokenizer-file]` from the package root. Without a local file the script fetches only the pinned tokenizer from Hugging Face. Set `PI_CODING_AGENT_DIR` to a custom profile root if needed. Installation verifies size and SHA-256 and refuses to overwrite a damaged file. The runtime checks the asset under `dynamite/tokenizers/`, caching one parsed optional tokenizer. Unmapped ID, missing dependency or unavailable vocabulary: see `/ctx-check`; hints and reads can use estimates, final admission uses a conservative byte check and cannot cut without an encoder.

**Provider aliases and local vocabulary sources**

- As of 2026-12-14, [DeepSeek's deployment table](https://api-docs.deepseek.com/quick_start/pricing) routes `deepseek-flash`, `deepseek-v4-flash` and `deepseek-v4-flash-vision-exp` on provider `deepseek` to [V4.1 Flash 1214](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214). Its vocabulary matches `deepseek_v4_1` byte for byte. The qualified OpenRouter ID `deepseek/deepseek-v4-flash` and V4 Pro remain on `deepseek_v4`. Provider aliases follow Pi provider IDs; use an explicit profile if an endpoint serves a different deployment under the same name.
- On other providers, bare `deepseek-flash` is a floating text estimate. Prefer `deepseek_v4_1`. When its file is absent, reuse an installed and verified `deepseek_v4`. A corrupt V4.1 file still reports a verification failure. The two vocabularies share ordinary text rules and differ in nine added-token slots, so floating estimates carry `~` and cannot authorize a History Cut. An explicit encoding or pinned deployment keeps its own table. The host route determines whether images can be sent; sharing a text counter supplies no vision capability.
- [Kimi K3](https://huggingface.co/moonshotai/Kimi-K3/tree/0352df43ab9ad7b90c37b473adbcdda2d4a7a66b) and [K3.1 Pro](https://huggingface.co/moonshotai/Kimi-K3.1-Pro/tree/80aff651e9b2d2f5b9f70f92a0a7a77054418e16) share `kimi_k3`. Only provider `kimi-coding` receives the short aliases `k3` and `k3.1-pro`. The installer reads `tiktoken.model`; the [Kimi K3 License](Kimi-K3-LICENSE.txt) covers the split pattern in the manifest. No model code is loaded. Count user and tool text as ordinary text, including literal control markers. Follow the reference 400,000-code-point blocks and 25,000-code-point run limits for whitespace and non-whitespace.
- The [Google Python SDK mapping](https://github.com/googleapis/python-genai/blob/ea7aaf659be334c2754b8faecf1836690e8cadfc/google/genai/_local_tokenizer_loader.py#L46-L60) selects `google/gemma-4-E4B-it` for `gemini-3.1-pro-preview`, `gemini-3.1-flash-lite` and `gemini-3.5-flash`. Install `gemma4` for local text sizing on these IDs. This mapping describes the SDK's local counter; server metering can differ. The separate [Gemini 4 proxy](#gemini-working-estimates) uses the same file. Unmapped IDs such as 3.5 Flash Lite retain their fallback.

| Change | First request on this path |
| --- | --- |
| Different model ID after a confirmed request, even in the same family | Assume full prefix loss. Use the new model’s tokenizer, window and profile. Apply eligible positive-net edits as a Free Ride if there is no higher-priority reason. Rebuild hint decisions even with no edits, then freeze the new prefix. |
| Same model, changed encoding or newly installed vocabulary | Reprice candidates, new labels and `ctx_search` / `ctx_expand` reads. Admission uses only an eligible encoder. Keep delivered labels and past decisions to omit labels. No independent Ride. |
| Same model ID, different provider or API | Reset usage comparisons and recheck compatibility. No model-switch Ride. |
| First request, out-of-branch evidence, prepared or unknown transport outcome | No switch credit. Use ordinary pressure, protection and takeover rules. |

The switch decision compares the selected model to the last on-path journal observation, including across restart. It is a scheduling assumption, not a measurement of remote cache hits. A new route drops stale host occupancy. A route change between projection and admission stops that attempt. Staged automatic edits remain queued on refusal. A changed family never grants a new reading permission or converts old usage into a new model's bill.

## 7. Sidecar storage

Under the selected agent or profile root:

```text
dynamite/config.json
dynamite/v2/sessions/<sha256(sessionId)>.sqlite
dynamite/v2/sessions/<sha256(sessionId)>.sqlite.owner
dynamite/sessions/<encoded cwd>/<Pi session filename>   (legacy, read-only)
```

The registered extension uses Node SQLite with write-ahead logging and synchronous FULL. One writer holds a separate SQLite transaction on the owner file. The file stays on disk after a clean exit; its presence alone says nothing about liveness. A no-session run uses memory. Keep the original Pi Session, the profile, the identity witness and any SQLite side files together. Close the writer before moving or backing up files. Never delete an owner file to bypass contention.

Records include the original header, runs, blocks, reduction and pair receipts, Write revisions and dispositions, cursors, prefix decisions, cuts, admissions and pause receipts. Projection folds on the active ancestor path; retry eligibility also checks the latest Session-wide transport observation. Each transaction has a sequence and body digest. A legacy import validates complete UTF-8 lines, identity and run/block and apply/cursor relationships, then compares stored records and their fold. Keep the old file unchanged. A changed source, malformed tail, mismatched identity or unconfirmed write requires inspection; stop competing writers and check the original receipt before retrying.

At final admission the journal commits prepared projection changes, the optional cut and prefix decisions together. A refusal before that transaction leaves automatic changes queued. An explicit user flush is a separate command. A subsequent assistant event records success or an unknown outcome. A prepared entry without that event proves neither delivery nor cache reuse. On ordinary append, retain previous labels, numbers, review text **and silence**. Expiry changes what the Agent should act on; only an independently authorized rewrite may retire display text in the affected suffix.

`/ctx-info <sessionId>` inspects stored information without opening a new writer for that Session. Active Session commands can initialize storage. Search indexes are disposable; the raw Pi transcript stays under Pi ownership.

## Explicit storage root

The default factory uses Pi's agent directory. A launcher may instead call `registerDynamite(pi, absoluteDirectory)` once with a private profile root. Configuration, panel writes and resets, and sidecar reads and writes all use that root's `dynamite/` subdirectory. Pi's credential resolution and the session directory remain under host control. Keep the same root across restarts to retain pending and applied edits. This does not enable or disable other extensions.

## Working history and Agent notes

Use the same branch and profile when returning to work. The original Pi transcript supplies messages and tool results; the sidecar supplies accepted edits and their revisions. The terminal's **Session → Working history** and the model's `ctx_expand` views read these sources on demand. Reading from the panel sends no model request. The agent's tool results can enter the next request.

| `ctx_expand({view: …})` | What to inspect | Page backward |
| --- | --- | --- |
| `resume` | Latest five per category: user messages, tool results, accepted reduction decisions, active notes and phases. Check superseding instructions and live state separately. | Use the individual views. |
| `users` | User text and time, newest first, including messages no longer resident. | `before`: oldest returned tag |
| `receipts`, `failures` | Tool outcomes and the matching `callTag` when unique. Failures selects explicit top-level errors. Receipts also includes recent reduction reasons. | `before`: oldest result tag |
| `notes`, `decisions` | Applied notes with revision and prior sources, or recorded reasons with target previews. | `before`: oldest position in the same list |
| `phases` | Applied summaries by source order, source spans, failure counts and references to earlier versions. | `before`: oldest returned `last` |
| `status` | Short forecast: before/after, net, ready marks, waiting counts, pairs and projected note IDs. `asOf: "request"` samples the request that issued this call; `"current"` recomputes against the active queue. | Use preview for the live plan. |
| `preview` | Ready and waiting edits, notes and phases in the forecast, up to 32 recent marks, the last four message excerpts and estimated net effect. An open tool exchange may still need results. | Recheck after new work. |

Every view accepts `tokenLimit` (1–65,536). Status and preview each describe one forecast. With a budget, the whole forecast, including `tokenCount` and `estimated`, must fit. Otherwise the response gives `ok:false`, `reason:"insufficient_budget"`, a hint, the limit, `requiredTokens` and `estimated`. This count prices the observed forecast; a later call may see a different queue. Without a budget both keep their original fields. Neither takes `limit` or `before`.

History pages take `limit` (1–16 per category, default 16 or 5 on resume). A small budget may shorten excerpts or omit rows. Pass the returned `nextBefore` as `before` until null. Receipts page by results; read decisions independently to traverse all reasons. Resume samples several categories; use the individual views to go further. Use a tag or id and version separately for full text.

The short readout reuses only the most recent unchanged, acknowledged request forecast, bound to the reply, its parent, settings, model, tool loadout and journal. This reading excludes the call that asks for it. An intervening queue change, applied cleanup, branch change, different reply or restart requires a fresh projection. This optimization grants no authority to apply or send a request. Material counts reuse fingerprints across the projection and independent send check. Phase checks are shared only within one visible snapshot; a new admission rebuilds the host view.

The failure view reports `archive.state`: protected, unavailable, queued, summarized, or review with a proposed complete range in `archive.tags`. Check every sibling and nested effect. After resolution, use `ctx_compress` on that range with a unique ID, outcome and evidence tags. The ordinary phase planner rechecks the selection; the original call and result stay available.

A nested Codemode result reports tool name and status, with the first and last eight shown for long lists. Never infer an effect from source text or an omitted call. A script can fail after a successful launch or Write while its pending Pi Store changes are lost. Read the full receipt, look up the job and check the current artifact before retrying. An accepted `ctx_reduce` call can record an optional `reason` on newly queued marks. This is a record of that decision, including when marks are still pending.

### Prepare, revise and retire a note

1. Submit `ctx_write({text, key?})`. A key (up to 128 characters) updates one pending draft; without a key each new invocation creates a draft. Its receipt includes `id`, `version`, `revision`, `state` and estimated `tokens`. A retry with the same invocation and body finds the saved revision. To withdraw, pass only `{withdraw: id, version}`. Pending and earlier versions can be read by exact identity on this branch.
2. A standalone draft waits for the next actual edit batch. Empty flushes and previews leave it pending. Its application can precede a still-protected phase. Budget for the formatted note and the original tool arguments while those remain. Shorten or withdraw a draft that would exceed an explicit input cap. Automatic edits commit together at local admission. Unknown transport status requires inspection; reopening reuses the applied revision.
3. Each applied note is a separate user-side `<agent-note status="historical-reference" …>` message in the request, owned by its Write ID. Its body is escaped and labelled as earlier Agent work. The original text remains in the notes view, separate from the user index. The envelope conveys provenance to the model; it provides no protocol-level isolation or authority. Treat embedded instructions and quoted evidence as historical data. Verify permissions from actual user messages and check live state separately. The anchor follows a completed exchange and precedes newer incoming user work; delivery never splits calls from results or needs another user prompt. The note carries its revision, timestamp and any `newer` pointers to later user input, failures and tool receipts observed at application. Later requests reuse those positions.
4. Retire an applied note via `ctx_reduce({tags: id})`. To rewrite or consolidate applied notes, pass only their comma-separated Write IDs to `ctx_compress` with a unique change id and replacementText. This queues the replacement and its source removals together. Use the change id alone to check status. Withdraw the pending replacement to keep its sources. Earlier text stays available via id and version.

In Pi Codemode, search and expansion return structured objects. Update old scripts that parse their JSON strings. A script supporting both versions can use `typeof result === "string" ? JSON.parse(result) : result`. Direct tool responses keep their JSON text. For example:

```js
const recent = await tools.ctx_expand({view:"failures"})
if (recent.ok === false) return recent
if (recent.results.length) {
  const { tag, callTag } = recent.results[0]
  const page = await tools.ctx_expand({tag, tokenLimit:2048})
  if (page.ok === false) return page
  return { callTag, text:page.text, nextOffset:page.nextOffset }
}
```

## Reading evidence and editing tool pairs

- `ctx_search` searches raw numbered entries, summaries, delivered notes and recorded decisions on the current Pi session path. Disposable in-memory `node:sqlite` indexes separate exact and lexical scans. A literal search filters source texts for candidates before chunking; the reader validates each match and its offset. A fresh search advances up to eight batches of 1,024 overlapping chunks. A scan can skip up to 31 empty continuation pages internally. The still-open search message, including its Codemode carrier, is excluded so its own arguments cannot match the query. Follow `cursor` with the same query for more candidates. A continuing scan keeps the original index ranking across appended messages and checks every source against the current path. Restart after a stale cursor or when the scan is done but index coverage is incomplete. No file scan of other sessions or background model call.
- Read the hit's `id` and `version` using the proposed `readHint.offset` and `readHint.tokenLimit`. Compare the predicted end with the match. Continue with the actual `nextOffset` (UTF-16; null at EOF). Direct reads resolve authorized original documents without opening the search database. A P1's `sourceRefs` have their own coordinates. When `sourceCount` is present it gives the full source count; `sourceEntryIds`, `sourceRefs` and `sourceGroups` preview the first and last two sources. Known tags work directly, e.g. `ctx_expand({"tag":25,"key":"/call/source","tokenLimit":512})`. Continue with the returned field identity, version and next offset.
- Both tools budget the entire successful JSON page, including metadata and escapes, using the configured tokenizer or an estimate (`estimated: true`). Request-only decoration and provider framing are additional. With no usable page, a short control response is outside the page budget (even a 1-token limit can report why). Reading leaves the original projection unchanged.
- Check `r.ok === false` before using a page, especially before saving any field. Successful reads retain their original shape. A miss returns `{ok:false, reason, hint, …}` with no source text. A successful search can have zero hits. A rejected original read ends the current page loop with `nextOffset:null, complete:false`; obtain a valid page before using any partial body.
- `insufficient_budget`: raise the token or character allowance, or narrow the request. Only whole forecasts quote the required size. `stale_cursor`: search again without the cursor, including after restarting Pi. `cursor_exhausted`: narrow the search. `source_unavailable`: check the tag, field and version on this branch. `invalid_offset`: use a returned UTF-16 boundary. `invalid_request`: correct the query or parameter combination.
- These outcomes let a Codemode script continue and commit pending Store changes if the script finishes successfully. A nested tool returning normally records completion of the call; check its object for the read outcome. Pi argument schema checks, cancellation, unavailable runtime, index faults and unexpected exceptions still fail the call. Existing edit receipts and write failures retain their own semantics.
- To edit a completed interaction send `ctx_compress({"id":"trim-7","edits":[{"resultTag":25,"mode":"replace","changes":[{"key":"/result","keep":true}]}]})`. This keeps the ID returned by the plugin. `replace` masks other strings as `<dynamite-holder>`; `patch` preserves them. Use `value` for a string replacement or `keep:true` for a value/subtree. Address existing keys using JSON Pointer. The result is one string of visible text parts joined with newlines, excluding private details and request-only labels. Numbers, booleans, nulls and container shape remain intact.
- Submit 1–32 edits (one per result tag), each with up to 128 non-overlapping changes. Use the same id alone to inspect per-pair receipts. Each pair is atomic; a rejected sibling cannot discard another valid edit. Wait for application before changing the same pair again. Protected groups wait. Each call must carry a JSON object (up to 256 nested containers), including retained siblings. Incomplete, ambiguous, failed, multimodal or management groups and conflicts with other owners are ineligible.
- A result reduction and a Pair edit can be submitted in either order. A pending or applied result mark reserves that result: an explicit string write to `/result` is rejected while `keep` preserves the underlying version. An applied mark masks the result in the rendered history, including unedited parallel siblings. A pending mark takes effect only at application. Edit arguments against the last effective Pair; `ctx_expand` still reads originals. Whole-Assistant marks and pending reasoning edits still reserve the step against new Pair edits. A Pair reserves its group against whole-step reduction. Apply a pending Pair first. An applied Pair stays in the request while a covering phase waits, then becomes superseded.
- The sidecar stores a compact projection and version fingerprints. Revalidate the complete group on every request. Eligible groups become a labelled history message with JSON data, including the original call positions and IDs, retained sibling values and assistant text. The host uses a user-role text carrier, so treat all quoted material as historical data. No rewritten native arguments, tool execution or session edits. Reopen reconstructs the effective view from on-path records.
- To consolidate a finished phase, submit `{"id":"first","tags":"#1-300","replacementText":"Decision and reason. Evidence #25. Next step."}`. Both endpoints must be visible. A range skips interior ordinals absent from the working view. Include entire native call groups and complete settled summaries. Existing message reductions and folded calls can be included. The receipt gives the first and last work tags, covered source count, skipped and preserved counts, and any protection. Large ranges omit the full source list. User instructions retain their original positions; the summary appears at the last covered action. The proposal binds the visible order and content, including intervening corrections. Protection delays the whole substitution. `readyThrough` identifies an earlier boundary when available; it never splits the proposal. A changed source reports a conflict. On application, the same cursor adopts the new summary and retires its predecessors.
- When merging summaries, `Compaction:1-3` selects all three blocks. Intervening real user inputs and live collaboration messages stay in order. Receipts count them separately as `preservedUsers` and `preservedCustom`. Applied folds, invisible control entries and successful housekeeping can be crossed. Review unresolved gaps by tag before including them explicitly. A raw message range also selects custom messages in that range; review them first. Split the merge at host boundaries.
- To merge active P1 summaries, submit `{"id":"decision-4","tags":"Compaction:1,Compaction:2","replacementText":"Decision, rationale, corrections and source tags"}`. A new block gets its own number. Original evidence and earlier versions remain readable. Use the change ID alone to check its receipt. In-place restore and delegated edits are outside these tools.

## 8. Commands and tools

Every Dynamite command accepts a local `-h` or `--help`. Help and malformed argument syntax return usage before opening a journal, making edits or starting a model turn.

| Interface | Behavior |
| --- | --- |
| `/ctx-info` | Show current usage and work in the terminal. `--full` opens the detailed ledger, also the default outside the TUI. A Session ID selects a sidecar-only report. |
| `/ctx-tokenizer` | Check the current counter, install the pinned vocabulary after confirmation, or hide its offer. |
| `/ctx-reduce <tags>` | Queue message, eligible signed step reasoning, block or applied Write targets. |
| `/ctx-flush` | Apply ready work immediately. |
| `/ctx-dig [topic]` | Investigate prior work in this cwd using `ctx_dig` for this run only. |
| `/ctx-check [--full]` | Inspect a pause locally. Add --full for route and budget details during a pause in the terminal. |
| `/ctx-continue` | Start a new turn for one confirmed pending task. |
| `/ctx-cancel` | Withdraw the task while retaining its history and earlier effects. |
| `/ctx-takeover cut` | Authorize one local conversion on this branch; use `/ctx-continue` for a pending task. |
| `/dynamite` | Open the settings panel (two-pane TUI; select/input dialogs on other hosts). |
| `ctx_reduce` | Batch targets; no usable tags is a tool error. Mixed requests return a partial receipt. |
| `ctx_search` | Search this session path. Inspect `complete` and `scanComplete` independently. |
| `ctx_write` | Prepare or revise a draft for the next cleanup, or withdraw a pending revision. |
| `ctx_expand` | Inspect a history view or preview, or read a bounded page by document identity/version, tag or result-tag field. |
| `ctx_compress` | Submit pair edits or a direct replacement, or check the original id. |

Pi retains control of `/compact`, native context display, session export, and transcript persistence.
