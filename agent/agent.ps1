#Requires -Version 5.1
<#
  Tether agent (PowerShell, no installs, no admin needed)
  Connects out to the Cloudflare Worker and:
    - sends CPU / RAM / uptime / process list while a panel is open
    - forwards Windows toast notifications
    - runs the launch actions below and ends processes on request

  Run from the web:   irm <link to the raw file> | iex
  Change the email:   & ([scriptblock]::Create((irm <link to the raw file>))) -Reset
  Run a local copy:   powershell -ExecutionPolicy Bypass -File .\agent.ps1   (add -Reset to change the email)
  Stop: Ctrl+C

  On first run it asks for the email of the person who will use this PC. Only that email,
  logged in through Cloudflare Access, sees and controls this PC. The email is saved in
  %LOCALAPPDATA%\Tether\config.json, next to the log.
#>
param([switch]$Reset)

& {
# ======================= SETTINGS =======================
$Server        = "wss://tether.bunnxr.com/ws/agent"
$PcName        = $env:COMPUTERNAME
$StatsInterval = 3      # seconds, only while a panel is open
$Notifications = $true

# Icons are built from code points so the file has no emoji and survives any encoding.
function Icon([int[]]$cp) { -join ($cp | ForEach-Object { [char]::ConvertFromUtf32($_) }) }

# open = app / folder / file / URL / ms-settings: URI (Start-Process)
# run + args = exact program and arguments
$Actions = @(
    @{ id = "explorer";  label = "Explorer";   icon = (Icon 0x1F4C1);         open = "explorer.exe" }
    @{ id = "chrome";    label = "Chrome";     icon = (Icon 0x1F310);         open = "chrome.exe" }
    @{ id = "calc";      label = "Calculator"; icon = (Icon 0x1F9EE);         open = "calc.exe" }
    @{ id = "notepad";   label = "Notepad";    icon = (Icon 0x1F4DD);         open = "notepad.exe" }
    @{ id = "downloads"; label = "Downloads";  icon = (Icon 0x2B07, 0xFE0F);  open = "$env:USERPROFILE\Downloads" }
    @{ id = "settings";  label = "Settings";   icon = (Icon 0x2699, 0xFE0F);  open = "ms-settings:" }
    @{ id = "lock";      label = "Lock PC";    icon = (Icon 0x1F512);         run = "rundll32.exe"; args = "user32.dll,LockWorkStation" }
)
# ========================================================

$ErrorActionPreference = "Stop"

$Dir = Join-Path $env:LOCALAPPDATA "Tether"
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
$LogFile    = Join-Path $Dir "agent.log"
$ConfigFile = Join-Path $Dir "config.json"

$PcName = ($PcName -replace '[^A-Za-z0-9._-]', '-')
if ($PcName.Length -gt 40) { $PcName = $PcName.Substring(0, 40) }

function Log([string]$msg) {
    $line = "{0} {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $msg
    Write-Host $line
    try { Add-Content -Path $LogFile -Value $line -Encoding UTF8 } catch {}
}

# ---------------- owner email ----------------
$Email = ""
if (-not $Reset -and (Test-Path $ConfigFile)) {
    try { $Email = [string](Get-Content $ConfigFile -Raw | ConvertFrom-Json).email } catch {}
}
if ($Email -notmatch '^[^@\s]+@[^@\s]+\.[^@\s]+$') {
    Write-Host ""
    Write-Host "Who will use this PC from the panel?"
    Write-Host "Enter the email they log in with. Only that account will see and control this PC."
    do {
        $Email = (Read-Host "Email").Trim()
        if ($Email -notmatch '^[^@\s]+@[^@\s]+\.[^@\s]+$') { Write-Host "That doesn't look like an email, try again." }
    } until ($Email -match '^[^@\s]+@[^@\s]+\.[^@\s]+$')
    [pscustomobject]@{ email = $Email } | ConvertTo-Json | Set-Content -Path $ConfigFile -Encoding UTF8
    Write-Host "Saved. To change it later, run the script with -Reset."
    Write-Host ""
}
$Email = $Email.ToLower()

# TLS 1.2 for Windows PowerShell 5.1 (.NET Framework)
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

# Processes the panel may never end (ProcessName, lowercase)
$Protected = @("idle", "system", "registry", "memory compression", "smss", "csrss", "wininit", "winlogon",
    "services", "lsass", "svchost", "dwm", "fontdrvhost", "explorer", "sihost", "ctfmon", "powershell", "pwsh")

# ---------------- notification database reader (uses Windows' built-in winsqlite3.dll) ----------------
$WpnPath = Join-Path $env:LOCALAPPDATA "Microsoft\Windows\Notifications\wpndatabase.db"
$NotifReady = $false
if ($Notifications) {
    try {
        if (-not ("WpnDb" -as [type])) {
            Add-Type -Language CSharp -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public class WpnRow { public long Id; public string Payload; public string App; }

public static class WpnDb {
    const string L = "winsqlite3.dll";
    [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern int sqlite3_open_v2(byte[] f, out IntPtr db, int flags, IntPtr vfs);
    [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern int sqlite3_close_v2(IntPtr db);
    [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern int sqlite3_busy_timeout(IntPtr db, int ms);
    [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern int sqlite3_prepare_v2(IntPtr db, byte[] sql, int n, out IntPtr stmt, IntPtr tail);
    [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern int sqlite3_bind_int64(IntPtr stmt, int i, long v);
    [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern int sqlite3_step(IntPtr stmt);
    [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern long sqlite3_column_int64(IntPtr stmt, int i);
    [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern IntPtr sqlite3_column_blob(IntPtr stmt, int i);
    [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern int sqlite3_column_bytes(IntPtr stmt, int i);
    [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern int sqlite3_finalize(IntPtr stmt);
    [DllImport(L, CallingConvention = CallingConvention.StdCall)] static extern IntPtr sqlite3_errmsg(IntPtr db);

    static byte[] Z(string s) { return Encoding.UTF8.GetBytes(s + "\0"); }

    static string Col(IntPtr st, int i) {
        IntPtr p = sqlite3_column_blob(st, i);
        int n = sqlite3_column_bytes(st, i);
        if (p == IntPtr.Zero || n <= 0) return "";
        byte[] b = new byte[n];
        Marshal.Copy(p, b, 0, n);
        return Encoding.UTF8.GetString(b);
    }

    static IntPtr Open(string path) {
        IntPtr db;
        int rc = sqlite3_open_v2(Z(path), out db, 1 /* SQLITE_OPEN_READONLY */, IntPtr.Zero);
        if (rc != 0) { if (db != IntPtr.Zero) sqlite3_close_v2(db); throw new Exception("sqlite open failed: " + rc); }
        sqlite3_busy_timeout(db, 2000);
        return db;
    }

    static IntPtr Prep(IntPtr db, string sql) {
        IntPtr st;
        int rc = sqlite3_prepare_v2(db, Z(sql), -1, out st, IntPtr.Zero);
        if (rc != 0) throw new Exception("sqlite prepare failed: " + Marshal.PtrToStringAnsi(sqlite3_errmsg(db)));
        return st;
    }

    public static long MaxId(string path) {
        IntPtr db = Open(path);
        try {
            IntPtr st = Prep(db, "SELECT IFNULL(MAX(Id), 0) FROM Notification");
            try { return sqlite3_step(st) == 100 ? sqlite3_column_int64(st, 0) : 0; }
            finally { sqlite3_finalize(st); }
        } finally { sqlite3_close_v2(db); }
    }

    public static List<WpnRow> Since(string path, long lastId) {
        var rows = new List<WpnRow>();
        IntPtr db = Open(path);
        try {
            IntPtr st = Prep(db,
                "SELECT n.Id, n.Payload, IFNULL(h.PrimaryId, '') FROM Notification n " +
                "LEFT JOIN NotificationHandler h ON n.HandlerId = h.RecordId " +
                "WHERE n.Type = 'toast' AND n.Id > ?1 ORDER BY n.Id");
            try {
                sqlite3_bind_int64(st, 1, lastId);
                while (sqlite3_step(st) == 100) {
                    rows.Add(new WpnRow { Id = sqlite3_column_int64(st, 0), Payload = Col(st, 1), App = Col(st, 2) });
                }
            } finally { sqlite3_finalize(st); }
        } finally { sqlite3_close_v2(db); }
        return rows;
    }
}
"@
        }
        if (Test-Path $WpnPath) {
            $script:LastNotifId = [WpnDb]::MaxId($WpnPath)
            $NotifReady = $true
            Log "Notification reader ready (last id $script:LastNotifId)"
        } else {
            Log "Notification database not found; notifications disabled"
        }
    } catch {
        Log "Notification reader unavailable: $($_.Exception.Message)"
    }
}

function Get-AppName([string]$primary) {
    # "com.squirrel.Discord.Discord" -> Discord, "MSTeams_8wekyb3d8bbwe!MSTeams" -> MSTeams
    $s = ($primary -split '!')[0]
    $s = ($s -split '_')[0]
    $s = ($s -split '\.')[-1]
    if ($s) { return $s } elseif ($primary) { return $primary } else { return "App" }
}

function Read-Notifications {
    if (-not $NotifReady) { return @() }
    try { $rows = [WpnDb]::Since($WpnPath, $script:LastNotifId) }
    catch { Log "Notification DB read failed: $($_.Exception.Message)"; return @() }
    $out = @()
    foreach ($r in $rows) {
        if ($r.Id -gt $script:LastNotifId) { $script:LastNotifId = $r.Id }
        try {
            $xml = [xml]$r.Payload
            $texts = @($xml.GetElementsByTagName("text") | ForEach-Object { $_.InnerText.Trim() } | Where-Object { $_ })
        } catch { $texts = @() }
        if ($texts.Count -eq 0) { continue }
        $out += [pscustomobject]@{
            type  = "notif"
            app   = Get-AppName $r.App
            title = $texts[0]
            body  = ($texts | Select-Object -Skip 1) -join "`n"
        }
    }
    return $out
}

# ---------------- system info ----------------
$OsCaption = "Windows"
try { $OsCaption = (Get-CimInstance Win32_OperatingSystem).Caption } catch {}

function Get-Hello {
    [pscustomobject]@{
        type = "hello"
        info = [pscustomobject]@{
            host    = $env:COMPUTERNAME
            os      = $OsCaption
            user    = $env:USERNAME
            actions = @($Actions | ForEach-Object { [pscustomobject]@{ id = $_.id; label = $_.label; icon = $_.icon } })
        }
    }
}

$script:CpuPrev = @{}
$script:LastSample = $null
$NCpu = [Environment]::ProcessorCount

function Get-Stats {
    $now = [DateTime]::UtcNow
    $elapsed = 0
    if ($script:LastSample) { $elapsed = ($now - $script:LastSample).TotalSeconds }
    $script:LastSample = $now

    $next = @{}
    $procs = foreach ($p in Get-Process) {
        if ($p.Id -eq 0) { continue }
        $cpuSec = 0.0
        try { $t = $p.TotalProcessorTime; if ($t) { $cpuSec = $t.TotalSeconds } } catch {}
        $next[$p.Id] = $cpuSec
        $pct = 0.0
        if ($elapsed -gt 0 -and $script:CpuPrev.ContainsKey($p.Id)) {
            $pct = [math]::Max(0, ($cpuSec - $script:CpuPrev[$p.Id]) / ($elapsed * $NCpu) * 100)
        }
        [pscustomobject]@{
            pid  = $p.Id
            name = $p.ProcessName
            cpu  = [math]::Round($pct, 1)
            mem  = [math]::Round($p.WorkingSet64 / 1MB, 1)
        }
    }
    $script:CpuPrev = $next

    $cpu = 0
    try { $cpu = [int](Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'").PercentProcessorTime }
    catch { try { $cpu = [int]((Get-CimInstance Win32_Processor | Measure-Object LoadPercentage -Average).Average) } catch {} }

    $os = Get-CimInstance Win32_OperatingSystem
    $totalGB = $os.TotalVisibleMemorySize / 1MB   # KB -> GB
    $freeGB  = $os.FreePhysicalMemory / 1MB
    $usedGB  = $totalGB - $freeGB

    [pscustomobject]@{
        type   = "stats"
        cpu    = [math]::Min(100, $cpu)
        ram    = [pscustomobject]@{ percent = [math]::Round($usedGB / $totalGB * 100, 1); used = [math]::Round($usedGB, 2); total = [math]::Round($totalGB, 2) }
        uptime = [int]((Get-Date) - $os.LastBootUpTime).TotalSeconds
        procs  = @($procs)
    }
}

# ---------------- commands ----------------
function Invoke-Launch([string]$id) {
    $a = $Actions | Where-Object { $_.id -eq $id } | Select-Object -First 1
    if (-not $a) { return @($false, "Unknown action '$id'") }
    try {
        if ($a.open) { Start-Process -FilePath $a.open }
        elseif ($a.run) {
            if ($a.args) { Start-Process -FilePath $a.run -ArgumentList $a.args } else { Start-Process -FilePath $a.run }
        }
        else { return @($false, "Action '$id' has no open or run") }
        return @($true, "Launched $($a.label)")
    } catch {
        return @($false, "$($a.label): $($_.Exception.Message)")
    }
}

function Invoke-Kill($procId, [string]$name) {
    $procId = $procId -as [int]
    if (-not $procId) { return @($false, "Bad PID") }
    if ($procId -eq $PID) { return @($false, "Refusing to end the agent") }
    $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if (-not $p) { return @($false, "PID $procId already gone") }
    if ($name -and $p.ProcessName -ne $name) { return @($false, "PID $procId is now $($p.ProcessName), not $name. Not ending it") }
    if ($Protected -contains $p.ProcessName.ToLower()) { return @($false, "$($p.ProcessName) is protected") }
    try {
        Stop-Process -Id $procId -Force
        return @($true, "Ended $($p.ProcessName) ($procId)")
    } catch {
        return @($false, "Could not end $($p.ProcessName): $($_.Exception.Message)")
    }
}

# ---------------- websocket ----------------
function Send-Json($ws, $obj) {
    $json = if ($obj -is [string]) { $obj } else { $obj | ConvertTo-Json -Depth 6 -Compress }
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    $seg = [ArraySegment[byte]]::new($bytes)
    if (-not $ws.SendAsync($seg, [Net.WebSockets.WebSocketMessageType]::Text, $true, [Threading.CancellationToken]::None).Wait(15000)) {
        throw "send timed out"
    }
}

function Handle-Message($ws, [string]$text) {
    if ($text -eq "pong") { return }
    try { $m = $text | ConvertFrom-Json } catch { return }
    switch ($m.type) {
        "watch" {
            $script:Watching = [bool]$m.on
            Log ("Panel " + $(if ($script:Watching) { "open: streaming stats" } else { "closed: stats paused" }))
        }
        "refresh" { Send-Json $ws (Get-Hello) }
        "cmd" {
            if ($m.cmd -eq "launch") { $res = Invoke-Launch $m.id }
            elseif ($m.cmd -eq "kill") { $res = Invoke-Kill $m.pid $m.name }
            else { $res = @($false, "Unknown command") }
            Log "cmd $($m.cmd) $($m.id)$($m.pid) -> $($res[1])"
            Send-Json $ws ([pscustomobject]@{ type = "result"; ok = $res[0]; msg = $res[1] })
        }
    }
}

function Start-Session($ws) {
    Send-Json $ws (Get-Hello)
    $buf = New-Object byte[] 65536
    $seg = [ArraySegment[byte]]::new($buf)
    $ms = New-Object System.IO.MemoryStream
    $recv = $null
    $nextStats = [DateTime]::MinValue
    $nextNotif = [DateTime]::MinValue
    $nextPing = (Get-Date).AddSeconds(30)

    while ($ws.State -eq [Net.WebSockets.WebSocketState]::Open) {
        if (-not $recv) { $recv = $ws.ReceiveAsync($seg, [Threading.CancellationToken]::None) }
        if ($recv.Wait(250)) {
            $r = $recv.Result
            $recv = $null
            if ($r.MessageType -eq [Net.WebSockets.WebSocketMessageType]::Close) { Log "Server closed the connection"; break }
            $ms.Write($buf, 0, $r.Count)
            if ($r.EndOfMessage) {
                $text = [Text.Encoding]::UTF8.GetString($ms.ToArray())
                $ms.SetLength(0)
                Handle-Message $ws $text
            }
        }

        $now = Get-Date
        if ($script:Watching -and $now -ge $nextStats) {
            Send-Json $ws (Get-Stats)
            $nextStats = $now.AddSeconds($StatsInterval)
        }
        if ($NotifReady -and $now -ge $nextNotif) {
            foreach ($n in Read-Notifications) {
                Log "Notification from $($n.app): $($n.title)"
                Send-Json $ws $n
            }
            $nextNotif = $now.AddSeconds(1.5)
        }
        if ($now -ge $nextPing) {
            Send-Json $ws "ping"
            $nextPing = $now.AddSeconds(30)
        }
    }
}

# ---------------- main loop ----------------
$backoff = 1
Log "Tether agent starting as '$PcName' for $Email -> $Server"
while ($true) {
    $script:Watching = $false
    $ws = New-Object System.Net.WebSockets.ClientWebSocket
    try {
        $ws.Options.SetRequestHeader("Authorization", "Bearer $Email")
        $ws.Options.KeepAliveInterval = [TimeSpan]::FromSeconds(20)
        $uri = [Uri]("{0}?pc={1}" -f $Server, [Uri]::EscapeDataString($PcName))
        Log "Connecting..."
        if (-not $ws.ConnectAsync($uri, [Threading.CancellationToken]::None).Wait(15000)) { throw "connect timed out" }
        Log "Connected"
        $backoff = 1
        Start-Session $ws
    } catch {
        $e = $_.Exception
        $msg = $e.Message
        while ($e.InnerException) { $e = $e.InnerException; $msg += " | " + $e.Message }
        Log "Connection lost: $msg"
        if ($msg -match "'401'") { Log "$Email isn't registered in the Worker. Add it as a *_TOKEN secret, or run with -Reset to use another email." }
    } finally {
        try { $ws.Dispose() } catch {}
    }
    Start-Sleep -Seconds $backoff
    $backoff = [math]::Min($backoff * 2, 30)
}
}
