#requires -Version 7.0
[CmdletBinding()]
param(
    [string]$Workspace = 'D:\Projects\pakka-works',
    [string]$Directory = (Get-Location).Path,
    [string]$ProfileRoot = "$HOME/.pi/profiles/pakka-dynamite-trial",
    [string]$BashExtension = 'D:/Projects/PiAgent/plugins/pi-bash-bg/index.ts',
    [switch]$Check, [switch]$Continue
)
$ErrorActionPreference = 'Stop'
$workspacePath = (Resolve-Path -LiteralPath $Workspace).Path
$cwd = (Resolve-Path -LiteralPath $Directory).Path
$relative = [IO.Path]::GetRelativePath($workspacePath,$cwd)
if ($relative -match '^\.\.([/\\]|$)' -or [IO.Path]::IsPathRooted($relative)) {throw 'Choose a Pakka workspace directory.'}
$entry = Join-Path $PSScriptRoot 'pakka-trial.ts'
$skill = Join-Path $PSScriptRoot '../skills/dynamite-memory/SKILL.md'
$lens = "$HOME/.pi/agent/npm/node_modules/pi-lens/dist/index.js"
$pretty = "$HOME/.pi/agent/npm/node_modules/pi-pretty-tui/extensions/index.ts"
$skills = @(
    $skill, 'D:/Projects/alphaworld-swe/skills/alphaworld-swe/SKILL.md',
    'D:/Projects/PiAgent/skills/state-evo/skills/SKILL.md',
    "$HOME/.pi/agent/git/github.com/mapleluvr/Ockle/skills/test-driven-development/SKILL.md",
    "$HOME/.pi/agent/git/github.com/mapleluvr/Ockle/skills/systematic-debugging/SKILL.md",
    "$HOME/.pi/agent/git/github.com/mapleluvr/Ockle/skills/receiving-code-review/SKILL.md",
    "$HOME/.pi/agent/skills/ego-browser/SKILL.md",
    "$HOME/.pi/agent/skills/cu-automation/SKILL.md",
    "$HOME/.pi/agent/npm/node_modules/pi-lens/skills"
)
$pi = (Get-Command pi.ps1 -CommandType ExternalScript).Source
$root = [IO.Path]::GetFullPath($ProfileRoot)
$hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($cwd))).Substring(0,24)
$sessions = Join-Path $root "sessions/$hash"
$cfg = Join-Path $root 'dynamite/config.json'
foreach ($p in @($lens,$pretty,$entry,$skill,$BashExtension,"$workspacePath/AGENTS.md")) {
    if (!(Test-Path -LiteralPath $p -PathType Leaf)) {throw "Missing required resource: $p"}
}
if (!(Test-Path -LiteralPath $cfg)) {
    if (Test-Path -LiteralPath $root) {throw "Incomplete trial profile: inspect $root before retrying."}
    $null = New-Item -ItemType Directory -Path "$root/dynamite"
    $initial = @{
        enabled=$true; autoCompress=$false; compressionFallbackToSessionModel=$false
        threshold=@{mode='tokens';tokens=200000}; protectedTail=@{steps=6;tokens=16000}
        queueThresholdTokens=24000; showTokenHints=$true; reviewTools=$true
        tokenProfiles=@(@{provider='openai';model='gpt-6.3-astra';api='openai-responses';trustUsage=$true;encoding='o200k_base';hardInputTokens=267904;imageReserveTokens=8192})
    }
    [IO.File]::WriteAllText($cfg,($initial | ConvertTo-Json -Depth 6))
}
# Keep global preferences, replacing only the Memory instructions in this process.
$prefs = "$HOME/.pi/agent/APPEND_SYSTEM.md"
$append = if(Test-Path $prefs){[IO.File]::ReadAllText($prefs) -replace '(?m)^.*ctx_memory.*\r?\n?', ''}else{''}
$append += "`nDynamite owns this Session. Only new reviews are current. Use the dynamite-memory skill. Capture durable project decisions in authorized project documents. Read repository rules before working.`n"
$appendFile = Join-Path $root "instructions-$PID.md"
if (Test-Path -LiteralPath $appendFile) {throw 'Inspect existing trial prompt file first.'}
[IO.File]::WriteAllText($appendFile,$append)
$oldRoot = $env:PI_DYNAMITE_TRIAL
$oldAudit = $env:PI_DYNAMITE_AUDIT
Push-Location -LiteralPath $cwd
try {
    $env:PI_DYNAMITE_TRIAL = $root
    $env:PI_DYNAMITE_AUDIT = '1'
    $launch = @('--offline','--no-extensions','--no-mcp','--no-prompt-templates','--no-skills',
        '--append-system-prompt',$appendFile,'--session-dir',$sessions,
        '-e','builtin:codemode','-e','builtin:tool-search','-e',$pretty,'-e',$BashExtension,'-e',$lens,'-e',$entry,
        '--models','openai/gpt-6.3-astra','--model','openai/gpt-6.3-astra:xhigh')
    foreach ($path in $skills) {
        if (!(Test-Path -LiteralPath $path)) {throw "Missing development skill: $path"}
        $launch+=@('--skill',$path)
    }
    $state=$null; $report=$null; $commands=@()
    # Pi writes UTF-8 JSON lines. A legacy Windows code page can consume a
    # closing quote as the second byte of a CJK character in a skill description.
    $priorEncoding = [Console]::OutputEncoding
    try {
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        $events = @('{"type":"get_state"}','{"type":"get_commands"}') | & $pi @launch --no-session --mode rpc
    } finally {
        [Console]::OutputEncoding = $priorEncoding
    }
    if($LASTEXITCODE){throw 'Pi preflight failed.'}
    foreach ($line in $events) {
        $e=$line | ConvertFrom-Json -Depth 48
        if($e.command -eq 'get_state'){$state=$e.data}
        if($e.command -eq 'get_commands'){$commands=@($e.data.commands.name)}
        if($e.method -eq 'notify' -and $e.message -like 'DY_CHECK *'){$report=$e.message.Substring(9) | ConvertFrom-Json}
    }
    if(!$report -or !$state -or $state.messageCount -ne 0) {throw 'Incomplete preflight. Check Pi 1.10.0 and the trial package.'}
    if($Check){$report|ConvertTo-Json -Depth 4}
    if(!$report.trusted -or !$report.skill -or !$report.hardInputTokens -or !$report.imageReserveTokens -or
       $state.autoCompactionEnabled -ne $false -or $report.auto -or !$report.enabled -or $report.warnings.Count -or
       $report.provider -ne 'openai' -or $report.model -ne 'gpt-6.3-astra' -or $report.api -ne 'openai-responses' -or
       $state.thinkingLevel -ne 'xhigh' -or !$report.usage -or $report.encoding -ne 9001 -or
       $report.target.mode -ne 'tokens' -or $report.target.tokens -gt 0.8*$report.contextWindow) {throw 'Check model, context window, tokenizer and auto compaction settings.'}
    $expected='ctx_compress,ctx_expand,ctx_reduce,ctx_search'
    $registered='ctx_compress,ctx_dig,ctx_expand,ctx_reduce,ctx_search'
    if(($report.owners -join ',') -ne $registered -or 'ctx_dig' -in $report.tools -or $report.stray -or
       'ctx-dig' -notin $commands -or 'ctx-check' -notin $commands -or 'ctx-continue' -notin $commands -or
       'ctx-cancel' -notin $commands -or 'ctx-takeover' -notin $commands -or 'dynamite' -notin $commands) {throw 'Unexpected context tools or global prompt. Trial halted.'}
    foreach ($name in @(($expected -split ',') + @('codemode','bg_run','lens_diagnostics'))) {
        if($name -notin $report.tools) {throw "Unavailable tool: $name"}
    }
    if (!$report.workspace) {throw 'Missing workspace AGENTS.md. Check project trust and context files.'}
    Write-Host "Pakka trial | $cwd | $($report.target.tokens) / $($report.contextWindow) | $sessions"
    if($Check){return}
    if([Console]::IsInputRedirected -or [Console]::IsOutputRedirected){throw 'Start in an interactive PowerShell terminal.'}
    if($Continue){
        $last=Get-ChildItem -LiteralPath $sessions -Recurse -File -Filter '*.jsonl' | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
        if(!$last){throw 'No trial Session found for this directory.'}
        $header=[IO.File]::ReadLines($last.FullName) | Select-Object -First 1 | ConvertFrom-Json
        $key=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($header.id))).ToLowerInvariant()
        $db="$root/dynamite/v2/sessions/$key.sqlite"
        if(!(Test-Path $db) -or !(Test-Path "$db.owner")){throw 'Missing trial sidecar. Preserve the original Session and inspect the profile.'}
        $launch+=@('--session',$last.FullName)
    }
    $env:PI_DYNAMITE_AUDIT=$null
    & $pi @launch
    if($LASTEXITCODE){throw "Pi exited $LASTEXITCODE"}
} finally {
    Pop-Location
    $env:PI_DYNAMITE_TRIAL=$oldRoot
    $env:PI_DYNAMITE_AUDIT=$oldAudit
    Remove-Item -LiteralPath $appendFile
}
