# Registra a tarefa agendada do plantão (a cada 2h, só com o usuário logado, sem janela) e cria
# agents/MODE = rehearsal se não existir. Desligar: Disable-ScheduledTask SportsEdgeAgentsOnCall
# ou criar agents/DISABLED.
param([string]$Repo = 'C:\Users\vict_\Desktop\lol betting')
$ErrorActionPreference = 'Stop'
$Agents = Join-Path $Repo 'agents'
New-Item -ItemType Directory -Force $Agents | Out-Null
$mode = Join-Path $Agents 'MODE'
if (-not (Test-Path $mode)) { [IO.File]::WriteAllText($mode, 'rehearsal') }

$script = Join-Path $Repo 'scripts\agents\plantao.ps1'
$log = Join-Path $Agents 'plantao.log'
# conhost --headless: sem janela piscando a cada execução.
$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument (
  "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -Command " +
  "`"& '$script' *>> '$log'`"")
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Hours 2) `
  -RepetitionDuration (New-TimeSpan -Days 3650)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 45) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName 'SportsEdgeAgentsOnCall' -Action $action -Trigger $trigger -Settings $settings `
  -Principal $principal -Force | Out-Null
Get-ScheduledTask -TaskName 'SportsEdgeAgentsOnCall' | Select-Object TaskName, State
