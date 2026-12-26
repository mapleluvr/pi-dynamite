# pi-dynamite

A Pi Coding Agent extension that projects an append-only session into a smaller request context. It combines Agent-selected edits, a stable displayed prefix and provider feedback on request size. Asynchronous summarization is optional. The original session transcript is not rewritten.

**Use one context manager.** Disable Magic Context and competing projections. In Pi 1.10, turn **`/settings` → Auto-compact → `false`** if you want Dynamite alone to manage history. Pi can otherwise request its own summary even when Dynamite’s **Async compression** is off. Load Dynamite after other request editors. Pi gives extensions sequential hooks: another extension can still enlarge or rewrite a request after Dynamite checks it. Pi cannot guarantee the final payload or a hard safety boundary here. Prefer the Pakka host when you need stronger control of the request path.

**Compatibility:** Pi can switch between OpenAI Responses, Chat Completions, Codex Responses, Anthropic Messages and Google Generative AI in the same Session. Dynamite checks the full history available at Pi's request hook. Use `/ctx-check` to inspect the active model when needed. See [supported routes and measurement](docs/ctx-runtime-model.md#route-capabilities) and [what to do if history cannot be mapped](docs/ctx-runtime-model.md#changing-protocols). The optional [Pakka workspace trial launcher](docs/pakka-trial.md) runs an isolated Pi profile; it has the same Pi host boundary.

## Install

Install the revision you reviewed (replace `<commit>` with the full Git commit ID), restart Pi and run `/ctx-check` in a new Session:

```text
pi install git:github.com/mapleluvr/pi-dynamite@<commit>
```

For a local checkout, run `npm ci` in the package directory first. Then point Pi at that directory:

```text
pi install D:\Pi\extensions\pi-dynamite
```

For a one-invocation trial without changing package settings:

```text
pi -e D:\Pi\extensions\pi-dynamite
```

The extension uses Pi's host-provided `pi-ai`, `pi-coding-agent` and `typebox` as peers. Review [docs/ctx-runtime-model.md](docs/ctx-runtime-model.md) for the runtime contract and storage layout.

### Separate profiles

To isolate settings and sidecars for one experiment while keeping Pi's own login and sessions, load a single local extension that calls the named `registerDynamite(pi, absoluteDirectory)` export from `pi-dynamite/index.ts`. Choose a private user-owned directory outside the repository. Its `dynamite/` child holds config and session state, including changes made through `/dynamite`. Register only this entry point for that process. Normal loading still uses Pi's agent directory.

## Picking up work from another context manager

Disable Magic Context or the previous manager before loading Dynamite. Start **`pi` in the same working directory with the same Pi session storage**. In a fresh session run one command:

```text
/ctx-dig
```

Or narrow it down, e.g. `/ctx-dig SQLite writer`. The agent can find old requests, corrections and receipts, check your current files and Git state, and report the next step with sources. If the work is ambiguous, repeat the command with a topic before sending an ordinary message.

Use a fresh session rather than resuming or forking a transcript from the previous manager. Already opened it? Run `/new` first. Old tags, reminders, memory databases and permissions stay behind. Regular Dynamite sessions can still use Pi's normal resume.

**Privacy:** this starts a real agent turn. Requested text excerpts can include sensitive material, are sent to your selected model and become part of the new transcript. The history reader is read-only. Other Pi tools retain their usual permissions. See [scope and examples](docs/ctx-runtime-model.md#session-archaeology).

## Local workers with pi-subagents

Install both as normal Pi packages in the same profile. Run `/ctx-check` in the parent to inspect the local registration. No new launcher or additional model call is needed.

- For an authorized implementation task, select **`dynamite-worker`**. It has **write and shell access** plus the four core context tools and `ctx_write`. The scheduler lists it in its agent catalog, subject to discovery limits and permissions. In dynamic mode the catalog arrives with `subagents_enable`.
- For a restricted role, keep its existing permissions. Built-in `worker`, `scout` and `reviewer` can have explicit lists that omit the four tools. To enable active management on your own role, include `ctx_reduce, ctx_compress, ctx_search, ctx_expand` in its allowed tools. `ctx_write` is optional for handoffs. Keep any task-specific restrictions.
- Each local Pi child reads the profile with **its own model** and maintains its own history and queue. A missing or incomplete child receipt means you should check that run before retrying. To leave extension loading to the scheduler, set `"workerPolicy": "manual"` and reopen the parent. See [scope and receipts](docs/ctx-runtime-model.md#local-pi-workers).

## Custom API templates

A custom API can reuse one of the five supported request formats. For example, `pi-model-config`'s `oai-responses-ws` uses the OpenAI Responses template automatically. On the first matching request Dynamite shows the API, template and a way to change it. Transport and provider registration stay with Pi.

```text
/ctx-protocol                                  inspect current selection
/ctx-protocol openai-responses                 set the current API globally
/ctx-protocol my-gateway anthropic-messages     set another API globally
/ctx-protocol auto                             restore automatic selection
/ctx-protocol list                             show known APIs and overrides
```

The setting applies to every model and Session using that exact API ID in the same Pi agent directory. A paused task stays paused when you change settings. Check `/ctx-check`, then use `/ctx-continue` once if it confirms a pending request. [Template matching and history requirements](docs/ctx-runtime-model.md#custom-api-templates).

## Continuing on another model

Use Pi's `/model` normally, including when switching providers for the same model. Supported routes work without a per-provider setup step. Dynamite calibrates context occupancy automatically as you work. Changing providers starts a fresh comparison, even for the same model. No setup, probes or extra requests are needed.

For the final request check, Dynamite reserves matching signed replies using their reported output usage and allows 8,192 tokens per inline image by default. Chat Completions needs no signed reserve. Your explicit choices, including **Pause**, apply only to the matching provider, model and API.

A model change lets ready edits take effect and refreshes sizing. Switching provider, API or model drops foreign Thinking and signatures from the request and the working estimate. Switching back can reuse the original signed steps. On native Gemini 3/4, Dynamite fills a missing first signature on verified foreign calls in the active turn with Google's migration placeholder. Your existing call results stay in the Session even when the new API needs different call IDs, image layout or reasoning history. Switching API does not grant access to a different Session.

If a switch reports `MAPPING`, try the original route first. For example, a target without call IDs can make two parallel reads indistinguishable when results came back in reverse order. Inspect `/ctx-check`; use `/ctx-continue` only with a confirmed pending task. For history managed by another plugin, prefer a new Session and `/ctx-dig [topic]`.

**Using pi-retry?** After interrupting a response, check for completed tools or other effects. If it is safe to retry, switch models and use empty Enter or `/retry` as usual. After restarting Pi, reopen the original Session and type a short follow-up such as “continue the previous task” instead of pasting the task again. If Dynamite reports a pending request, use `/ctx-continue` after correcting the cause.

## Input capacity and recovery

Dynamite protects the last **5 steps** and the most recent **10,000 tokens** by default. The Agent can queue edits earlier. They take effect only after the material leaves both ranges. Adjust **Protected steps** or **Protected tokens** under `/dynamite` → **Settings**. Saved settings carry over on upgrade.

**Reading occupancy.** `/ctx-info` estimates your current projection, including new work since the last reply. `/ctx-info --full` separates that estimate, Pi's diagnostic figure and the provider's original numbers. A sudden unexplained jump puts the meter on watch. Work continues using local changes; consistent replies restore calibration. The old `trustUsage` key is ignored and disappears on the next settings save. See [how calibration works](docs/ctx-runtime-model.md#6-usage-accounting).

**Choosing a cleanup policy.** In `/dynamite` → **Session**, open **Cleanup trigger**. Pick **250k · fixed** to use that trigger across models, **Custom…** to enter a count (e.g. `225k`), or a share of each model window (default 65%, maximum 80%). Existing profiles keep their trigger.

**After cleanup** is the desired size of the working context after a major cleanup. At 250k, **Auto · ~150,000** aims to leave 100k for new work. A Session at 190k can keep working normally. The Agent should retain important material even if it lands above the goal. For a different goal, choose **Change goal…** and a percentage of the trigger (e.g. 70% keeps about 175k). Review both values and **Save policy** once. Cancel discards both changes.

**Preparing a batch.** In **Changes**, compare how much is ready with how much to seek by the trigger. At 232k with 32k ready you could land at 200k right now. If that batch stays the same until 250k, you would land at 218k, leaving 68k to find for a 150k goal. The Agent can review finished stages while you keep working.

**When the ready batch falls short**, check **Changes** → **Remaining**. The breakdown separates protected material, user messages, summaries, history markers and marked steps that still carry native arguments or reasoning. **Review phase** and **Review merge** show candidate ranges and their size before writing a new summary. The Agent can use `ctx_compress` if the work is finished. Keep decisions, open issues and source tags; use `ctx_expand` to check original evidence. Avoid counting the same material again in an individual reduction.

**If the Session is over the trigger**, open **Changes**. For example, `154 ready · 26 protected` means 154 reductions can apply now; 26 must wait. Check **After applying** for the estimated occupancy including any ready summaries and pair edits. **Apply ready changes…** lets you review and apply the whole batch without calling a model. Rewriting history can interrupt prompt caching and GPT reasoning replay. With only protected items left, you can keep working.

**To see what takes space**, open **Context**. It breaks local materials into tool arguments, signed reasoning, tool results and other content. **Tool declarations** are part of **System & tools**. Select the row to check whether the estimate comes from the local Pi tool set or a matching request. The headline uses the calibrated estimate. A Session can be above its cleanup trigger even when it fills only 30% of the model window.

**If a large call remains after its result is gone**, select the step in **Context**, or press `/` and search for its assistant tag or tool name. Check the arguments and reasoning estimates. **Read original** opens the local source, including an omitted result; use PgUp/PgDn to scroll. Return to queue remaining results, only replayable reasoning where available, or the whole step. The whole step includes assistant commentary and every parallel call. Choose it only when all are spent. The step size is a subtotal; see **Changes** for the projected effect of the ready batch.

The trigger guides **when to apply ready edits**. Growth forecasts can prompt earlier action. A provider with a smaller input limit can reject a request before you reach a fixed target. Pi chooses the requested maximum output. For example, a 272k window and 128k maximum output allow Dynamite to send a 150k estimated input unchanged and let the provider decide. Only set `hardInputTokens` if you want an explicit local ceiling. See `/ctx-info --full` for the last estimate, reported input, highest raw input reported on a successful request and most recent capacity refusal on this branch and endpoint.

**If replies get shorter**, compare **Session** → **Last output limit** with **Context** → **Recent limits** and run `/ctx-check`. A smaller projection can precede a fresh Usage report. For **near capacity**, review finished work before another large read. For **check gap**, inspect explicit output limits and extensions that change context. Check running tasks before reopening Pi. These notices leave the request and any work in progress alone.

- **Upgrading from a `CAPACITY` pause:** reopen the original Session and run `/ctx-continue` once. You can leave the model's maximum output and working threshold in place.
- **Provider refusal:** on a recognized OpenAI Responses or Chat Completions joint-limit error, Dynamite can retry the same input once with less output. If `PROVIDER_LIMIT` remains, switch to a larger model via `/model` or review `/ctx-takeover cut`, then use `/ctx-continue`. See [recovery conditions](docs/ctx-runtime-model.md#provider-capacity-feedback).
- **Unknown outcome:** check the original response and any completed actions before deciding whether to retry.

## When a task stops before sending

If Pi has already read the file, **keep the result and continue the same task**:

1. Run `/ctx-check`. It reports local capabilities and any pending step without calling a model.
2. After upgrading from an older `REASONING` or `MEDIA` pause, the defaults may already cover the saved result. If you explicitly selected **Pause**, use `/dynamite route` → **Signed reasoning** or **Image reserve** → **Default** to clear just that override. If a signature or output count is missing, or the media format is unsupported, check the source or switch with `/model`. [Route policy and JSON example](docs/ctx-runtime-model.md#route-capabilities).
3. When a pending input or continuation is confirmed, run `/ctx-continue` once. Leave the original prompt in place. Dynamite asks Pi to start a real model turn with the existing evidence. To drop the task instead, use `/ctx-cancel`. Check the effects of earlier tools separately.

**Truncation followed by a repeated `REASONING` pause:** update the extension and reopen the same Session. Run `/ctx-info --full` to check the last request's output limit and any empty truncated reasoning skipped during replay. On Responses and Codex Responses, a lone encrypted fragment with no visible work and zero usage can stay in the Session without blocking the next request. If `/ctx-check` confirms a pending task, run `/ctx-continue` once. This preserves the original branch and existing tool results. Pi still sets the next output budget.

A saved Session can be reopened with the same profile. If an older version showed `[CHANGED]` after a tool call, update and reopen the original Session with `/resume`. Extension storage such as a pi-pretty-tui footer no longer invalidates a pause. If `[CHANGED]` persists, inspect the branch; even a hidden message can change the task. An unknown delivery outcome or a changed branch requires inspection. A command cannot turn an ambiguous request into a safe retry. [Recovery rules and CLI signals](docs/ctx-runtime-model.md#continuing-a-stopped-task).

## Commands

Use `--help` or `-h` on any Dynamite command to check its arguments locally. For example, `/ctx-dig --help` starts no investigation; `/ctx-flush --help` leaves the queue alone.

- `/dynamite` opens the Session workbench in a terminal. Use **Settings** for protection and automatic compression, **Compression policy** for windows, model and retries. Press `/` to find a field. On narrow screens, Left returns to the page list.
- `/dynamite route` opens the current provider/model/API settings. Calibration is automatic. Saving a reserve leaves History Cut policy unchanged. Switching back reuses your choice; use separate provider names for unrelated endpoints.
- `/ctx-dig [topic]` starts a one-run, same-directory history investigation in a fresh session.
- `/ctx-info` shows session usage, trigger, goal, queued work, summaries and the current text counter. `/ctx-info --full` adds projection details, storage paths and the model ledger. `/ctx-info <sessionId>` reads the stored report for that Session.
- `/ctx-reduce <tags>` queues raw messages (`#4`, `#2,5-7`), completed blocks (`Compaction:2-3`) or just the reasoning from an eligible tool step (`Reasoning:4`, native Gemini or opt-in GPT Selective).
- `/ctx-flush` applies ready blocks, pair edits and queued reductions immediately. Pending notes join a ready batch.
- `/ctx-protocol [list | [api] <template | auto>]` inspects or changes the global request template. See [custom API templates](#custom-api-templates).
- `/ctx-check` shows a confirmed stop first in the terminal. Use `/ctx-check --full` for the provider, model, API, text sizing, reasoning, image and usage policies as well.
- `/ctx-tokenizer` checks the current text counter. In interactive Pi you can install a missing vocabulary for this profile.
- `/ctx-continue` continues one verified pending task. `/ctx-cancel` records a visible withdrawal without generation.
- `/ctx-takeover cut` authorizes one local conversion on this branch. For paused native history or a Fork, follow it with `/ctx-continue`. With no pending task it applies to the next direct input.

The model-side `ctx_reduce` tool shares the `/ctx-reduce` queue. Queueing does not change the current request; ready changes stay queued while there is headroom. They take effect on pressure, a compatible rewrite, or `/ctx-flush`. With no usable occupancy signal, queue volume or three more successful requests can also trigger a batch.

### Leave a handoff for the next cleanup

The agent can prepare the next step alongside ordinary work:

```js
return JSON.parse(await tools.ctx_write({
  key: "handoff",
  text: "Pilot started. Read receipt #25 and check the job before retrying. Follow the latest local-only instruction."
}))
```

- With the same key the agent can update a pending draft. An ordinary Write waits for an actual cleanup. The next ready batch may still leave a protected phase in the queue. See the combined forecast with `ctx_expand({"view":"preview"})`.
- Open **/dynamite → Changes → Pending Write** to read a draft and keep or withdraw that revision. Once applied, it appears as an Agent note. Queue its displayed `Write:<uuid>` with `/ctx-reduce` to remove it from future requests. A withdrawal or reduction leaves local history intact.
- On return, open **Session → Working history → Resume**. Check the latest user messages, notes and tool receipts. Under **Failed tools**, read the original result and follow **Call #…** to the script. An earlier nested call can succeed even if the script fails. Check live status before restarting anything. Reading here stays local.
- An Agent note records the author's information at writing time. Keep secrets out: tool arguments can already appear in a model request, and the note enters future requests when applied. [Lifecycle, reads and examples](docs/ctx-runtime-model.md#working-history-and-agent-notes).

**Finding a reply.** Dynamite leaves Assistant prose intact. In `[#33] [prev assistant: #32; trailing #33 is stale] continue`, #32 is the previous reply and #33 is the new user input. The same convention applies to signed replies. A separate `<agent-note>` on the user side is historical Agent memory. Check the original user instructions and current status before acting on it. [When addresses appear](docs/ctx-runtime-model.md#2-request-projection).

**Signed Anthropic tool turns.** While a native tool call survives a reduction, its signed Assistant turn stays intact, even when Thinking looks empty. Mark the Assistant and all paired results once the entire group is spent.

**Keep the call and its result.** On Gemini 3/4 via `google-generative-ai`, if a result shows `[call #44/2]`, use `/ctx-reduce Reasoning:44` or `ctx_reduce({"tags":"Reasoning:44"})` once that step’s reasoning is spent. This removes the Thinking summary and replaces the original signatures for the entire Assistant step, including parallel calls. Commentary, arguments and results stay in place. Use `#44` only when the commentary can go too. [Projection and protocol scope](docs/ctx-runtime-model.md#signed-gemini-tool-steps).

**Codemode upgrade.** `ctx_search` and `ctx_expand` now return objects inside Codemode. Replace `JSON.parse(await tools.ctx_expand(args))` with `await tools.ctx_expand(args)` and update search the same way. Direct tool text stays JSON. Use `const r = await tools.ctx_expand({view:"status", tokenLimit:400})` to check the issuing request or a refreshed forecast. Use `view:"preview"` for the live plan. Agent notes point to newer user instructions, failures and receipts observed before delivery.

Check **`r.ok === false`** before consuming a read. Expected misses (including a stale cursor, missing version or insufficient budget) return `reason` and `hint` so optional reads can coexist with other work in one script. Successful pages keep their existing fields. A bounded status or preview returns the complete forecast, or the number of tokens required. For a mandatory read, handle the miss before using any fields; throw explicitly if pending Store changes should be discarded. See [read outcomes](docs/ctx-runtime-model.md#reading-evidence-and-editing-tool-pairs).

The model can use `ctx_search` and `ctx_expand` to read original material from this session path, even after a reduction, and `ctx_compress` to replace contiguous ranges, rewrite or merge active summaries, or edit completed tool pairs. For example, keep result #25 and omit large string arguments with `{"id":"trim-7","edits":[{"resultTag":25,"mode":"replace","changes":[{"key":"/result","keep":true}]}]}`. See [reading and editing](docs/ctx-runtime-model.md#reading-evidence-and-editing-tool-pairs). These tools need exclusive names: do not load another context manager that registers them in the same Pi process.

**Summarize a finished phase.** For example, `ctx_compress({"id":"phase-1","tags":"#1-300","replacementText":"Report saved. Verify the input via #25."})` can cover already reduced messages, folded calls, applied Pair edits and whole earlier summaries. Choose visible endpoints and include complete calls. The receipt reports actual coverage; earlier host edits can leave gaps. User messages stay in their original order. A protected phase waits for one complete application. Check the same ID before retrying. Read an original immediately with `ctx_expand({"tag":25})`, including after reopening the session.

Large text results and serialized call arguments carry separate sizes, including calls to other plugins. Comparable, validated usage can add immediate assistant output and the previous step’s input growth on the next batch. To release a completed group's arguments, mark the assistant and **all** results only when none is needed. If the results were already marked, only the assistant tag remains. Complete, successful groups of any argument size can fold. Reopening an older session rechecks whole marks against the originals. To keep a path or other fields instead, the model can still edit the arguments with `ctx_compress`; hidden results stay hidden. [How whole interactions are projected](docs/ctx-runtime-model.md#2-request-projection). Review reminders and numbers can be disabled independently. See [feedback, optional tokenizers and route configuration](docs/ctx-runtime-model.md#request-only-feedback-for-the-model).

### GPT reasoning replay

On supported GPT-5.6 and GPT-6 Responses routes, open `/dynamite route` → **Reasoning replay**. Check the selection with `/ctx-check`.

| Choice | Effect |
| --- | --- |
| **Default** | Keep the host's replay policy and paired reasoning. Use this when compatibility is unknown. |
| **Current turn** | Send `reasoning.context: "current_turn"` with intact history. Ask the server to use only this user turn's reasoning. |
| **Selective (experimental)** | Allow `/ctx-reduce Reasoning:44` on a signed GPT tool step. Applied marks remove that step’s reasoning from requests while keeping its prose, calls and results. |

A provider may ignore or reject Current turn, or require a reasoning item alongside a call or message. Restore **Default** on that route before retrying a refused request. This suspends selective removal, including previously applied marks. Re-enabling Selective reactivates them. There is no automatic resend.

`/ctx-info --full` shows the signed reasoning counted, foreign steps excluded and the latest reported removals. A prefix edit can make a provider drop reasoning even inside the protected tail. GPT-6.2+ can defer small automatic edits for up to three successful replies to batch them. `/ctx-flush` still applies ready work directly.

## Tokenizers and switching models

For local counts on the current model, type **`/ctx-tokenizer`** in Pi. When a vocabulary is missing, a single line above the editor offers this shortcut until you start work. Check the source, license and size before choosing **Download & verify**. This fetches only the pinned vocabulary from Hugging Face. No chat text or Pi credentials are sent by the installer.

Press Esc to dismiss the offer or keep estimates for now. **Hide this offer for this vocabulary** silences that file across models in the current Pi profile. `/ctx-tokenizer` stays available. For a task paused for a missing encoder, check `/ctx-check` before resuming with `/ctx-continue`. Installation itself never resubmits the task.

Run `/ctx-check` for the active model's counting policy. Recognized OpenAI text encodings work with a normal installation including optional dependencies. GPT-5.x and GPT-6.x IDs with recognized variants, including Sol and Astra, select `o200k_base` automatically. Calibration uses normal requests. Automatic History Cut still requires an explicit local input ceiling. Other supported families share one verified vocabulary per family. For script or offline installation, run one of these commands from the installed package root (append a local vocabulary file path to skip the download):

```text
node scripts/install-tokenizer.mjs deepseek_v4_1
node scripts/install-tokenizer.mjs deepseek_v4
node scripts/install-tokenizer.mjs kimi_k3
node scripts/install-tokenizer.mjs gemma4
node scripts/install-tokenizer.mjs qwen3
```

**Model identity and API.** The model selects text and image estimates. The API determines how to read signatures and tool calls. For example, AnyRouter’s `gemini-4-neon-cc-format` uses Neon estimates over Anthropic Messages and `gpt-6-astra-cc-format` uses Astra estimates over Responses. Both keep their original IDs, settings and independent calibration. Supported GPT-5.6 and GPT-6 variants use a 32 px grid for readable PNG/JPEG images across APIs.

**DeepSeek Flash.** On compatible providers, the floating name `deepseek-flash` estimates text with `deepseek_v4_1`, reusing a verified `deepseek_v4` file if V4.1 is absent. The estimate leaves History Cut permissions unchanged. Pi’s model configuration determines image support. DeepSeek’s own `deepseek-flash` and `deepseek-v4-flash` retain their V4.1 mapping; OpenRouter’s `deepseek/deepseek-v4-flash` uses V4.

**Gemini 4.** On Argon, Carbon or Neon, use `/ctx-tokenizer` once to install Gemma 4. A verified file already in this Pi profile works immediately. Look for `gemma4 × 0.97 (estimate)` in `/ctx-check`. This improves working occupancy, size hints and reads. Without the file, text starts with a rough character estimate; allow several consistent replies for calibration. Leave the encoding override unset for automatic selection.

`/ctx-info --full` shows the current estimate for new images. Large images start at 1,120 tokens each. With a local counter, comparable signed replies can teach a different budget automatically. Chat Completions keeps the initial image estimate because its reasoning fields lack a replayable signature. The image reserve shown separately in `/ctx-check` applies to sending. Installing the Gemini 4 estimator leaves hard input limits and History Cut permissions unchanged. [Metering details](docs/ctx-runtime-model.md#gemini-working-estimates).

Kimi K3 and K3.1 Pro share [one Kimi vocabulary](docs/Kimi-K3-LICENSE.txt). Google's SDK maps Gemini 3.1 Pro Preview, 3.1 Flash Lite and 3.5 Flash to Gemma 4.

Each command explicitly downloads a pinned tokenizer from Hugging Face. For an offline install append the path to the matching local `tokenizer.json` or, for Kimi, `tiktoken.model`. Use the same `PI_CODING_AGENT_DIR` as the Pi profile. Normal requests never fetch tokenizers. Review [available assets and licenses](src/tokenizer-assets.json) and [selection, overrides and limits](docs/ctx-runtime-model.md#tokenizer-families-and-model-switches).

Switching models assumes a cold prompt cache. The first request can apply ready edits and refresh size labels even when both models use the same tokenizer. On the same model, changing only the tokenizer preserves prior labels and applies the new count to new results and reads.

## Runtime boundary

- A Pi `context` hook projects each outgoing request using the canonical session projection, including append-only context edits.
- Ordinals are assigned against the raw append-only entries, so omitted messages do not renumber later tags.
- Summaries are generated through Pi's exported `compact()` API with the selected model's Pi-resolved credentials. Compression windows are fixed before the first call; each model gets the configured number of attempts on the same window before the ordered fallback chain is tried.
- Projection and reduction affect request messages only. Pi persists the `/ctx-dig` custom message and its ordinary tool calls in the new session. Dynamite keeps the source transcript intact and leaves `/compact` and host storage to Pi.
- The extension uses a Session SQLite journal under the selected profile's `dynamite/` directory. A compatible old Dynamite sidecar is imported read-only. Preserve the original profile and transcript.
- An unaligned request pauses at the provider boundary. A permitted History Cut leaves a search marker in the outgoing history.

Dynamite uses built-in defaults until you save a setting or supply `~/.pi/agent/dynamite/config.json` (under the active Pi agent directory). Values and constraints are documented in [docs/ctx-runtime-model.md](docs/ctx-runtime-model.md).

## Development

Use Node 24 and the lockfile for the Pi 1.10.0 test harness. `npm test` checks the pinned [standalone Dynamite export](docs/feedback-source.md) and runs Pi against local fixtures for all five API layouts. `npm run test:wire` separately checks OpenAI prefix reuse, capacity and session operations.

```text
npm ci
npm test
npm run typecheck
npm run test:wire
```

Optional integration: `npm run test:workers -- <path-to-installed-pi-subagents-package>` runs isolated local Pi processes against a scripted loopback provider. The harness targets pi-subagents 0.90.0.

For an opt-in multi-day reconciliation trial with a real model, see the [print shop fixture](tests/live/README.md). Generating and checking the fixture are offline operations. Running the prompts in Pi uses your selected provider.
