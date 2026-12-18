---
name: restart-local-server
description: Restart the local SportsEdge server (start.js → server.js :3000 + bot.js) after code or .env changes and confirm it is healthy. Use when the user asks to start, restart or "ligar/reiniciar" the server, or after committing a change that the running bot must pick up.
---

# Restart the local server

The launcher is `node start.js` in the main checkout (`C:\Users\vict_\Desktop\lol betting`); it spawns
server.js and bot.js as children. Stop only that launcher and its children, never other node processes.

0. With `AUTO_BET_ENABLED=true` the launcher also runs the auge bettor. Killing it mid-bet marks that row
   `unknown` and halts the bettor (by design: real money may be on the book). Wait until no row is `placing`:

```powershell
(Invoke-WebRequest -UseBasicParsing -TimeoutSec 10 "http://localhost:3000/admin/auto-bets?days=1").Content |
  Select-String '"status":"placing"'   # no output = safe to restart
```

1. Find and stop the running launcher (PowerShell):

```powershell
$launchers = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'start\.js' }
foreach ($l in $launchers) {
  Get-CimInstance Win32_Process -Filter "ParentProcessId=$($l.ProcessId)" |
    ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop } catch {} }
  try { Stop-Process -Id $l.ProcessId -Force -ErrorAction Stop } catch {}
}
```

2. Start it hidden with Node 22 (better-sqlite3 is built for it) and keep the PID:

```powershell
$p = Start-Process -FilePath "$env:USERPROFILE\tools\node22\node.exe" -ArgumentList "start.js" `
  -WorkingDirectory "C:\Users\vict_\Desktop\lol betting" -WindowStyle Hidden -PassThru
$p.Id
```

3. Wait ~40s (migrations + boot), then check health:

```powershell
Start-Sleep 40
(Invoke-WebRequest -UseBasicParsing -TimeoutSec 10 http://localhost:3000/health).StatusCode
```

4. Scan the newest log for boot errors:

```bash
f=$(ls -t "C:/Users/vict_/Desktop/lol betting/logs"/sportsedge-*.log | head -1)
tail -400 "$f" | grep -E "\[ERROR\]|ReferenceError|TypeError|Applied [0-9]+ migrations" | tail -10
```

Report the new launcher PID, the /health status and any new ERROR. Expected noise, not errors:
"[migrations] WARN: N ID(s) out-of-order" (only when a migration is pending), "restart loop suspected" right after manual restarts,
"ADMIN_KEY não configurada" (local bind is 127.0.0.1 by design).
