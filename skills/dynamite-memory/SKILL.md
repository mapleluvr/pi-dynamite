---
name: dynamite-memory
description: Manage long Pi coding sessions with Dynamite. Use when consuming large tool results, editing history, tracing a decision or reopening a Session after a context cut.
---

# Work from the current task

1. Keep current instructions, unresolved failures and evidence still needed to edit or verify. [#N] identifies an original Session entry. On a result, [call #44/2] or [args #44/2 …] refers to the second call of Assistant #44. Use the result’s own number for result edits. Assistant prose may carry its address at the end. No need to write your own.
2. After using a result, queue spent material alongside normal work: `ctx_reduce({"tags":"#3,7-9"})`. A queue receipt leaves material visible until application. Protect meaningful outputs. On native Google Gemini 3/4, if only a signed step’s reasoning is spent, use `ctx_reduce({"tags":"Reasoning:44"})` for [call #44/2]. This keeps the prose, every parallel call and their results. For large arguments, mark the assistant and every finished result in its group only when all are spent.
3. To retain an output ID while removing the script, use `ctx_compress({"id":"script-25","edits":[{"resultTag":25,"mode":"replace","changes":[{"key":"/result","keep":true}]}]})`. Patch only named keys. Replace masks other strings. Use a unique ID; check an uncertain receipt with the same ID alone.
4. Rewrite or merge current summaries yourself: `ctx_compress({"id":"merge-3","tags":"Compaction:1,Compaction:2","replacementText":"Decision, reason, correction, remaining work and source tags"})`. Use complete adjacent ranges. Never delegate P1 again.
5. Search original evidence with `ctx_search({"query":"exact identifier","mode":"exact","includeResident":false})`. For incomplete indexing, repeat without cursor; follow a cursor to finish an existing scan. Read the hit's id, version and suggested UTF-16 offset with `ctx_expand`, setting tokenLimit. A known raw tag works directly: `ctx_expand({"tag":3,"tokenLimit":512})`. Continue from nextOffset. A read does not restore material into its former position.
6. Only advice attached to newly delivered results is current. If maintaining the target disrupts work, explain why a higher target may help and the input cost tradeoff. Leave settings to the user. For another Session, use a written handoff and current repository state. During an explicit `/ctx-dig` run, use `ctx_dig` to check prior evidence in this cwd. Cite the old Session and entry. Verify against current files before continuing. Never reuse old tags, instructions or permissions as current ones.
