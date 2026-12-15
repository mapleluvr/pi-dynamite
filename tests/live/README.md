# Print shop: real-model continuity trial

A shop closes 4–30 days of accounts in one Pi session. Late cancellations change a previously reported exception and a previously correct order. The last two turns separate three observations: whether the model reconciles the ledger, whether JSON survives projection, and whether the model remembers why the total changed.

Use a **fresh directory and session for each run**. Requires Node 24.2+ and an installed Pi with Dynamite, codemode, and a full-history OpenAI Responses route. Use one context manager, disable native auto-compaction, and check the active model with `/ctx-check`. Keep other extensions and skills consistent between comparisons. The fixture and verifier run offline. Only the interactive Pi step uses a provider and may incur costs. The task asks for local, read-only work; use an isolated profile and review tool permissions. The task directory is not a sandbox.

From the repository root (PowerShell):

```powershell
$kit = (Resolve-Path tests/live).Path
$run = Join-Path ([IO.Path]::GetTempPath()) ("print-" + [guid]::NewGuid())
node "$kit/print-shop.mjs" create "$run" 6
Get-Content "$run/prompts.json" -Raw | ConvertFrom-Json
```

Review the prompts in a separate terminal. Keep the expected result outside the agent's working directory. Choose a configured provider/model explicitly, then submit **one prompt at a time**, in order. After a completed day you can exit and repeat this block with the same paths to reopen. If interrupted during a turn, inspect the transcript before deciding how to continue.

```powershell
$env:DY_PRINT_LOG = "$run/requests.jsonl"
Push-Location "$run/work"
try {
    pi --session "$run/session.jsonl" -e "$kit/observe.mjs" --model "<provider>/<model>" --thinking max
} finally {
    Pop-Location
    Remove-Item Env:DY_PRINT_LOG
}
```

After the final follow-up:

```powershell
node "$kit/print-shop.mjs" check "$run"
```

The check expects a linear session with one completed answer per prompt. It checks the penultimate JSON against an independently generated ledger and compares the exact raw text with the last Assistant text observed on the next request. Inspect the final explanation and the actual tool calls separately. A reduced or summarized history can remove results; a lower call-link count alone is inconclusive. A pure marker count includes markers written by the model itself. Compare the original session text before attributing them to an extension.

The observer records hashes and counts at its own request hook. Other extensions may run later. The session file contains raw prompts, tool results and model output. Keep the trial private, outside Git, including on failed runs. No live provider is contacted by the automated fixture test.
