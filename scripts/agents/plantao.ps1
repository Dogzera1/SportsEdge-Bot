# Plantão SportsEdge: triagem sem LLM a cada execução; só chama o plantonista (Claude Code) quando há
# achado novo e o teto diário permite. Spec: docs/superpowers/specs/2026-12-13-agent-on-call-design.md
param(
  [string]$Repo = 'C:\Users\vict_\Desktop\lol betting',
  [string]$Worktree = 'C:\Users\vict_\Desktop\lol-betting-agents',
  [string]$Ref = 'main'
)
# Continue: no PowerShell 5.1, stderr informativo do git ("Preparing worktree") viraria erro fatal com Stop.
$ErrorActionPreference = 'Continue'
$NodeDir = Join-Path $env:USERPROFILE 'tools\node22'
$Node = Join-Path $NodeDir 'node.exe'
$env:PATH = "$NodeDir;$env:PATH"
$Agents = Join-Path $Repo 'agents'
New-Item -ItemType Directory -Force $Agents | Out-Null
$Journal = Join-Path $Agents 'journal.jsonl'
$Utf8 = New-Object System.Text.UTF8Encoding($false)

function Write-Journal([hashtable]$entry) {
  $entry['at'] = (Get-Date).ToUniversalTime().ToString('o')
  [IO.File]::AppendAllText($Journal, (($entry | ConvertTo-Json -Compress) + "`n"), $Utf8)
}

function Send-Summary([string]$runDir, [hashtable]$summary) {
  $file = Join-Path $runDir 'summary.json'
  [IO.File]::WriteAllText($file, ($summary | ConvertTo-Json -Depth 5), $Utf8)
  $sent = & $Node (Join-Path $Worktree 'scripts\agents\notify.js') $file --repo $Repo
  Write-Journal @{ action = 'notify'; run = $runDir; result = "$sent" }
}

# Falha do próprio plantão: journal + aviso + exit 1 (nunca passar em silêncio).
function Stop-Run([string]$why, [string]$runDir) {
  if (-not $runDir) {
    $runDir = Join-Path $Agents ('runs\' + (Get-Date -Format 'yyyy-MM-ddTHH-mm-ss') + '-failed')
    New-Item -ItemType Directory -Force $runDir | Out-Null
  }
  Write-Journal @{ action = 'run:failed'; run = $runDir; reason = $why }
  Send-Summary $runDir @{ fixes = @(); proposals = @(); alerts = @(); failure = $why }
  exit 1
}

if (Test-Path (Join-Path $Agents 'DISABLED')) { exit 0 }

# Worktree: código do main (nunca o diretório do usuário), resetada a cada execução.
if (-not (Test-Path $Worktree)) {
  git -C $Repo worktree add -B agents/work $Worktree $Ref 2>&1 | Out-Null
} else {
  git -C $Worktree reset --hard $Ref 2>&1 | Out-Null
  if ($LASTEXITCODE -eq 0) { git -C $Worktree clean -fd 2>&1 | Out-Null }
}
if ($LASTEXITCODE -ne 0) { Stop-Run "worktree $Worktree não pôde ser preparada a partir de $Ref" }
if (-not (Test-Path "$Worktree\node_modules")) {
  cmd /c mklink /J "$Worktree\node_modules" "$Repo\node_modules" | Out-Null
}
Copy-Item (Join-Path $Repo '.env') (Join-Path $Worktree '.env') -Force
$wtDb = Join-Path $Worktree 'sportsedge.db'
if (-not (Test-Path $wtDb) -or ((Get-Date) - (Get-Item $wtDb).LastWriteTime).TotalHours -gt 24) {
  # Os testes abrem sportsedge.db: cópia consistente via backup do better-sqlite3 (o banco vivo segue em uso).
  & $Node -e "const D=require(process.argv[1]);new D(process.argv[2],{readonly:true}).backup(process.argv[3])" `
    (Join-Path $Repo 'node_modules\better-sqlite3') (Join-Path $Repo 'sportsedge.db') $wtDb
}

$stateCli = Join-Path $Worktree 'scripts\agents\state-cli.js'
$prev = & $Node $stateCli prev --repo $Repo
$findingsFile = & $Node (Join-Path $Worktree 'scripts\agents\triage.js') --repo $Repo --prev $prev
if ($LASTEXITCODE -ne 0 -or -not $findingsFile) { Stop-Run 'triagem falhou (ver agents\plantao.log)' }
$runDir = Split-Path $findingsFile
$selJson = & $Node $stateCli select --repo $Repo --findings $findingsFile
if ($LASTEXITCODE -ne 0 -or -not $selJson) { Stop-Run 'state-cli select falhou (state.json corrompido?)' $runDir }
$sel = $selJson | ConvertFrom-Json

if (@($sel.newKeys).Count -eq 0) { Write-Journal @{ action = 'run:quiet'; run = $runDir }; exit 0 }
if (-not $sel.canRun) {
  Write-Journal @{ action = 'run:capped'; run = $runDir; pending = @($sel.newKeys).Count }
  # Each high finding is alerted at most once per 24h while capped (was: every 2h run).
  $alerts = @(& $Node $stateCli capped --repo $Repo --findings $findingsFile | ConvertFrom-Json | ForEach-Object { $_ })
  if ($alerts.Count -gt 0) {
    Send-Summary $runDir @{ fixes = @(); proposals = @(); alerts = $alerts; failure = $null }
  }
  exit 0
}

& $Node $stateCli begin --repo $Repo --findings $findingsFile
if ($LASTEXITCODE -ne 0) { Stop-Run 'state-cli begin falhou' $runDir }
$applyAllowed = if ($sel.applyAllowed) { 'true' } else { 'false' }
$prompt = @"
Plantão SportsEdge.
REPO=$Repo
WORKTREE=$Worktree
RUN_DIR=$runDir
APPLY_ALLOWED=$applyAllowed
NEW_KEYS=$(@($sel.newKeys) -join ',')
Leia RUN_DIR\findings.json e siga suas instruções de plantonista.
"@
$promptFile = Join-Path $runDir 'prompt.txt'
[IO.File]::WriteAllText($promptFile, $prompt, $Utf8)
Write-Journal @{ action = 'run:llm'; run = $runDir; keys = @($sel.newKeys).Count; apply_allowed = $applyAllowed }

& $Node (Join-Path $Worktree 'scripts\agents\run-claude.js') --prompt-file $promptFile --cwd $Worktree `
  --out (Join-Path $runDir 'claude.json') 2> (Join-Path $runDir 'claude.err')
$code = $LASTEXITCODE
$summaryFile = Join-Path $runDir 'summary.json'
if ($code -eq 0 -and (Test-Path $summaryFile)) {
  & $Node $stateCli finish --repo $Repo --findings $findingsFile --summary $summaryFile
  if ($LASTEXITCODE -ne 0) { Write-Journal @{ action = 'state:finish_failed'; run = $runDir } }
  $sent = & $Node (Join-Path $Worktree 'scripts\agents\notify.js') $summaryFile --repo $Repo
  Write-Journal @{ action = 'run:done'; run = $runDir; notify = "$sent" }
} else {
  $why = if ($code -eq 124) { 'timeout de 30 min' } elseif ($code -eq 0) { 'plantonista não gerou summary.json' } `
         else { 'erro do Claude CLI: ' + ((Get-Content (Join-Path $runDir 'claude.err') -Raw) -replace '\s+', ' ') }
  Stop-Run $why $runDir
}
