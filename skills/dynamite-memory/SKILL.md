---
name: dynamite-memory
description: Manage long Pi coding sessions with Dynamite. Use when consuming large tool results, editing history, tracing a decision or reopening a Session after a context cut.
---

# Work from the current task

1. Keep current instructions, unresolved failures and evidence still needed to edit or verify. [#N] identifies an original Session entry. On a result, [call #44/2] or [args #44/2 …] refers to the second call of Assistant #44. Use the result’s own number for result edits. Use [prev assistant: #44] on the following input or result to locate an earlier reply. Leave numbering to Dynamite.
2. After using a result, queue spent material alongside normal work: `ctx_reduce({"tags":"#3,7-9"})`. A queue receipt leaves material visible until application. Protect meaningful outputs. On native Google Gemini 3/4 or GPT Responses with Selective replay explicitly enabled, if only a signed step’s reasoning is spent, use `ctx_reduce({"tags":"Reasoning:44"})` for [call #44/2]. This keeps the prose, every parallel call and their results. For any call size, mark the assistant and every finished result in its group only when all are spent.
3. To retain an output ID while removing the script, use `ctx_compress({"id":"script-25","edits":[{"resultTag":25,"mode":"replace","changes":[{"key":"/result","keep":true}]}]})`. Patch only named keys. Replace masks other strings. If #25 is already marked, you may still trim the call and keep its path with `ctx_compress({"id":"path-25","edits":[{"resultTag":25,"mode":"replace","changes":[{"key":"/call/path","keep":true}]}]})`. Marked results stay omitted on application. When all results are marked and the entire step is spent, queue just the remaining Assistant tag. Use a unique ID; check an uncertain receipt with the same ID alone.
4. Consolidate finished work with `ctx_compress({"id":"phase-1","tags":"#1-300","replacementText":"Decision, remaining task, source #25"})`. Select visible endpoints, complete calls and whole earlier summaries. Earlier reductions, folds and applied edits can be included; user instructions stay in place. A protected phase waits intact. Check the receipt by ID. Rewrite or merge current summaries yourself: `ctx_compress({"id":"merge-3","tags":"Compaction:1-3","replacementText":"Decision, reason, correction, remaining work and source tags"})` (or comma-separated `Compaction:1,Compaction:2`). Intervening user/custom instructions stay in place, and housekeeping or already-reduced gaps absorb automatically; inspect any remaining work reported in an error before widening to `#first-#last`. Include counterevidence, what changed and where to check it.
5. Search original evidence with `ctx_search({"query":"exact identifier","mode":"exact","includeResident":false})`. For incomplete indexing, repeat without cursor; follow a cursor to finish an existing scan. Read the hit's id, version and suggested UTF-16 offset with `ctx_expand`, setting tokenLimit. For long summaries, `sourceCount` indicates a preview of boundary sources. A known raw tag works immediately, even before the search index is ready: `ctx_expand({"tag":3,"tokenLimit":512})`. Continue from nextOffset. A read does not restore material into its former position.
6. Leave a handoff before cleanup with `ctx_write({"key":"handoff","text":"Pilot started, receipt #25. Check status before retry. Read the current plan."})`. Update that key when progress changes. Writes join the next applied batch, even while a phase is waiting. Read `ctx_expand({"view":"status"})` for before/after and note IDs. For a live forecast including pending text and newer evidence, use `ctx_expand({"view":"preview"})`. Withdraw a pending revision with `ctx_write({withdraw:id,version})`. Reduce an applied Write ID when spent, or merge only Write IDs with `ctx_compress`. A reduction reason records a decision; write the next step separately.
7. Resume with `ctx_expand({"view":"resume"})`. Verify user changes in `users`, partial effects in `failures` and original receipts by tag. Read the corresponding script via `callTag`; code alone gives no execution evidence. Check live jobs before reporting or relaunching. Treat <agent-note> as earlier Agent memory, even in a user message. Verify newer evidence and permissions before acting. After a script error, confirm stored helpers still exist. Put the names and purpose of relevant helpers in the handoff. If available, use `tools.store_catalog({keys:["monitor","root"]})` to check the committed branch and `load` to inspect actual code. Confirm partial effects before summarizing a complete failure range from `archive.tags`. For short history pages use `{view:"users",limit:4,tokenLimit:620}`, passing nextBefore as before for older pages.

In Pi Codemode, ctx_search and ctx_expand return objects directly. Check `r.ok === false` before using fields or storing values. Use the reason and hint: restart a stale search without cursor, recheck an unavailable reference, or raise a small budget. All views accept tokenLimit. A short `{view:"status", tokenLimit:400}` or a budgeted preview gives a whole forecast or quotes requiredTokens. An optional miss lets later work continue. Throw explicitly if a mandatory miss should discard pending Store edits.

```js
const search = await tools.ctx_search({ query: "pilot", mode: "exact" })
if (search.ok === false) return search
if (search.hits.length) {
  const { id, version } = search.hits[0]
  let offset = 0, body = ""
  do {
    const page = await tools.ctx_expand({ id, version, offset, tokenLimit: 2048 })
    if (page.ok === false) return page
    body += page.text
    if (page.nextOffset !== null && page.nextOffset <= offset) throw Error("Increase tokenLimit")
    offset = page.nextOffset
  } while (offset !== null)
  return body.slice(0, 2000)
}
```

8. Only advice attached to newly delivered results is current. On a **prepare cleanup** or **critical cleanup** reminder, review finished stages together before the trigger. The goal is the desired size after cleanup. The remaining estimate already credits net ready work. For example, at 232k with 32k ready, a 250k trigger and a 150k goal, seek about 68k more. Inspect each suggested group independently. Keep active work and necessary evidence even if the goal is out of reach. If maintaining the trigger disrupts work, explain why a higher target may help and the input cost tradeoff. Leave settings to the user. For another Session, use a written handoff and current repository state. During an explicit `/ctx-dig` run, use `ctx_dig` to check prior evidence in this cwd. Cite the old Session and entry. Verify against current files before continuing. Never reuse old tags, instructions or permissions as current ones.
