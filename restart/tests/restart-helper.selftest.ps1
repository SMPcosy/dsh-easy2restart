[CmdletBinding()]
param(
    [switch]$IncludeDefaultTiming
)

# Isolated Windows self-test for restart\restart.ps1.
# It only targets a dummy executable compiled under a unique temp directory.
# It never discovers or signals the real DSH process.
# Native failure dialogs are suppressed through the documented test hook.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$script:testRoot = Join-Path ([IO.Path]::GetTempPath()) ('easy2restart-selftest-' + [Guid]::NewGuid().ToString('N'))
$script:dummyExe = Join-Path $script:testRoot 'DummyRestartTarget.exe'
$script:dummySourcePath = Join-Path $script:testRoot 'DummyRestartTarget.cs'
$script:helper = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\restart.ps1'))
$script:results = New-Object System.Collections.ArrayList
$script:utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$script:envNames = @(
    'DSH_EASY2RESTART_TEST_GRACEFUL_MS',
    'DSH_EASY2RESTART_TEST_LAUNCH_MS',
    'DSH_EASY2RESTART_TEST_KILL_ROUNDS',
    'DSH_EASY2RESTART_TEST_OVERALL_MS',
    'DSH_EASY2RESTART_TEST_NO_DIALOG',
    'DSH_SELFTEST_DUMMY_DIR',
    'DSH_SELFTEST_DUMMY_EXIT',
    'DSH_SELFTEST_DUMMY_SPAWN_LINGER',
    'DSH_SELFTEST_DUMMY_BRANCH_MS',
    'DSH_SELFTEST_DUMMY_LATE_MS',
    'ELECTRON_RUN_AS_NODE',
    'DSH_SUBPROCESS_RUNNER',
    'NODE_OPTIONS',
    'ELECTRON_ENABLE_LOGGING'
)
$script:savedEnv = @{}
foreach ($name in $script:envNames) {
    $script:savedEnv[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}

function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw ('ASSERT: ' + $Message) }
}

function Set-OrClearEnv {
    param([string]$Name, [string]$Value)
    if ($null -eq $Value) {
        [Environment]::SetEnvironmentVariable($Name, $null, 'Process')
    } else {
        [Environment]::SetEnvironmentVariable($Name, $Value, 'Process')
    }
}

function Get-ProcessOrNull {
    param([int]$ProcessId)
    try { return Get-Process -Id $ProcessId -ErrorAction Stop } catch { return $null }
}

function Wait-ForFile {
    param([string]$Path, [int]$TimeoutMs = 6000)
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
        if (Test-Path -LiteralPath $Path) { return $true }
        Start-Sleep -Milliseconds 25
    }
    return $false
}

function Read-PidFile {
    param([string]$Path)
    Assert-True (Wait-ForFile -Path $Path -TimeoutMs 6000) ('pid file did not appear: ' + $Path)
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt 3000) {
        try {
            $text = [IO.File]::ReadAllText($Path).Trim()
            $parsed = 0
            if ([int]::TryParse($text, [ref]$parsed) -and $parsed -gt 0) { return $parsed }
        } catch { }
        Start-Sleep -Milliseconds 25
    }
    throw ('could not parse pid file: ' + $Path)
}

function Assert-NoBomUtf8 {
    param([byte[]]$Bytes, [string]$Label)
    Assert-True ($null -ne $Bytes -and $Bytes.Length -gt 0) ($Label + ' is empty')
    $hasBom = ($Bytes.Length -ge 3 -and $Bytes[0] -eq 0xEF -and $Bytes[1] -eq 0xBB -and $Bytes[2] -eq 0xBF)
    Assert-True (-not $hasBom) ($Label + ' must not start with a UTF-8 BOM')
}

function Get-StatusRecord {
    param([string]$Path)
    Assert-True (Test-Path -LiteralPath $Path) ('status file missing: ' + $Path)
    $bytes = [IO.File]::ReadAllBytes($Path)
    Assert-NoBomUtf8 -Bytes $bytes -Label 'status file'
    $text = [Text.Encoding]::UTF8.GetString($bytes)
    Assert-True ($text.TrimStart().StartsWith('{')) 'status JSON must start with {'
    $json = $text | ConvertFrom-Json
    return [pscustomobject]@{ Bytes = $bytes; Text = $text; Json = $json }
}

function Stop-AllDummyProcesses {
    try {
        $left = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath -eq $script:dummyExe })
        foreach ($p in $left) {
            $id = [int]$p.ProcessId
            try { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue } catch { }
        }
    } catch { }
}

function Set-CaseEnvironment {
    param(
        [string]$StateDir,
        [int]$GraceMs = 1500,
        [int]$LaunchMs = 700,
        [bool]$ImmediateExit = $false,
        [bool]$SpawnLinger = $false
    )
    Set-OrClearEnv 'DSH_EASY2RESTART_TEST_GRACEFUL_MS' ([string]$GraceMs)
    Set-OrClearEnv 'DSH_EASY2RESTART_TEST_LAUNCH_MS' ([string]$LaunchMs)
    Set-OrClearEnv 'DSH_EASY2RESTART_TEST_KILL_ROUNDS' '4'
    Set-OrClearEnv 'DSH_EASY2RESTART_TEST_OVERALL_MS' '20000'
    Set-OrClearEnv 'DSH_EASY2RESTART_TEST_NO_DIALOG' '1'
    Set-OrClearEnv 'DSH_SELFTEST_DUMMY_DIR' $StateDir
    if ($ImmediateExit) { Set-OrClearEnv 'DSH_SELFTEST_DUMMY_EXIT' '1' } else { Set-OrClearEnv 'DSH_SELFTEST_DUMMY_EXIT' $null }
    if ($SpawnLinger) { Set-OrClearEnv 'DSH_SELFTEST_DUMMY_SPAWN_LINGER' '1' } else { Set-OrClearEnv 'DSH_SELFTEST_DUMMY_SPAWN_LINGER' $null }
    Set-OrClearEnv 'DSH_SELFTEST_DUMMY_BRANCH_MS' $null
    Set-OrClearEnv 'DSH_SELFTEST_DUMMY_LATE_MS' $null
    # Injected into the helper's inherited environment; the launched dummy
    # records what it actually inherited after the helper clears these.
    Set-OrClearEnv 'ELECTRON_RUN_AS_NODE' '1'
    Set-OrClearEnv 'DSH_SUBPROCESS_RUNNER' 'selftest-injected-runner'
    Set-OrClearEnv 'NODE_OPTIONS' '--require=selftest-injected'
    Set-OrClearEnv 'ELECTRON_ENABLE_LOGGING' '1'
}

function New-CasePaths {
    param([string]$CaseName)
    $dir = Join-Path $script:testRoot $CaseName
    [void][IO.Directory]::CreateDirectory($dir)
    $stateDir = Join-Path $dir 'dummy-state'
    [void][IO.Directory]::CreateDirectory($stateDir)
    return [pscustomobject]@{
        Dir       = $dir
        StateDir  = $stateDir
        Status    = (Join-Path $dir 'status.json')
        Log       = (Join-Path $dir 'helper.log')
    }
}

function Start-DummyTree {
    param([string]$StateDir, [int]$BranchMs = 0, [int]$LateMs = 0)
    Set-OrClearEnv 'DSH_SELFTEST_DUMMY_EXIT' $null
    Set-OrClearEnv 'DSH_SELFTEST_DUMMY_SPAWN_LINGER' $null
    Set-OrClearEnv 'DSH_SELFTEST_DUMMY_BRANCH_MS' $null
    Set-OrClearEnv 'DSH_SELFTEST_DUMMY_LATE_MS' $null
    if ($BranchMs -gt 0) { Set-OrClearEnv 'DSH_SELFTEST_DUMMY_BRANCH_MS' ([string]$BranchMs) }
    if ($LateMs -gt 0) { Set-OrClearEnv 'DSH_SELFTEST_DUMMY_LATE_MS' ([string]$LateMs) }
    $proc = Start-Process -FilePath $script:dummyExe -ArgumentList @('tree', $StateDir) -PassThru
    $mainPid = Read-PidFile (Join-Path $StateDir 'main.pid')
    $branchPid = Read-PidFile (Join-Path $StateDir 'branch.pid')
    $grandchildPid = Read-PidFile (Join-Path $StateDir 'grandchild.pid')
    $childPid = Read-PidFile (Join-Path $StateDir 'child1.pid')
    Assert-True (Wait-ForFile (Join-Path $StateDir 'ready.flag')) 'dummy tree did not become ready'
    Assert-True (Wait-ForFile (Join-Path $StateDir 'branch-ready.flag')) 'dummy branch did not become ready'
    $tree = [pscustomobject]@{ Main = $mainPid; Branch = $branchPid; Grandchild = $grandchildPid; Child = $childPid }
    foreach ($id in @($mainPid, $branchPid, $grandchildPid, $childPid)) {
        Assert-True ($null -ne (Get-ProcessOrNull $id)) ('dummy tree process not alive before helper: ' + $id)
    }
    Assert-True ($proc.Id -eq $mainPid) 'tree launcher PID should equal dummy main PID'
    return $tree
}

function Start-DummyWindow {
    param([string]$StateDir, [bool]$SpawnLinger)
    Set-OrClearEnv 'DSH_SELFTEST_DUMMY_EXIT' $null
    if ($SpawnLinger) { Set-OrClearEnv 'DSH_SELFTEST_DUMMY_SPAWN_LINGER' '1' } else { Set-OrClearEnv 'DSH_SELFTEST_DUMMY_SPAWN_LINGER' $null }
    $proc = Start-Process -FilePath $script:dummyExe -ArgumentList @('window', $StateDir) -PassThru
    $mainPid = Read-PidFile (Join-Path $StateDir 'window.pid')
    Assert-True (Wait-ForFile (Join-Path $StateDir 'window-ready.flag') 8000) 'dummy window did not become ready'
    $lingerPid = 0
    if ($SpawnLinger) {
        $lingerPid = Read-PidFile (Join-Path $StateDir 'linger-child.pid')
        Assert-True ($null -ne (Get-ProcessOrNull $lingerPid)) 'dummy lingering child not alive before helper'
    }
    Assert-True ($proc.Id -eq $mainPid) 'window launcher PID should equal dummy main PID'
    Assert-True ($null -ne (Get-ProcessOrNull $mainPid)) 'dummy window process not alive before helper'
    return [pscustomobject]@{ Main = $mainPid; Linger = $lingerPid }
}

function Invoke-HelperObserved {
    param(
        [int]$MainPid,
        [string]$ExePath,
        [string]$StatusPath,
        [string]$LogPath,
        [int]$TimeoutMs = 25000
    )
    $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $quotedHelper = '"' + $script:helper + '"'
    $argList = @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $quotedHelper,
        '-MainPid', [string]$MainPid,
        '-ExePath', ('"' + $ExePath + '"'),
        '-StatusPath', ('"' + $StatusPath + '"'),
        '-LogPath', ('"' + $LogPath + '"')
    )
    $proc = Start-Process -FilePath $psExe -ArgumentList $argList -PassThru -WindowStyle Hidden
    $initial = $null
    $observed = New-Object System.Collections.ArrayList
    $timedOut = $false
    try {
        $sw = [Diagnostics.Stopwatch]::StartNew()
        while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
            $proc.Refresh()
            if ($proc.HasExited) { break }
            if (Test-Path -LiteralPath $StatusPath) {
                try {
                    $rec = Get-StatusRecord -Path $StatusPath
                    if ($null -eq $initial) { $initial = $rec }
                    $sig = ([string]$rec.Json.state) + '/' + ([string]$rec.Json.phase) + '/' + ([string]$rec.Json.message)
                    if (-not ($observed -contains $sig)) { [void]$observed.Add($sig) }
                } catch { }
            }
            Start-Sleep -Milliseconds 12
        }
        if (-not $proc.HasExited) {
            $timedOut = $true
            try { Stop-Process -Id $proc.Id -Force -ErrorAction Stop } catch { }
            [void]$proc.WaitForExit(2000)
        } else {
            [void]$proc.WaitForExit(2000)
        }
    } finally {
        try {
            $proc.Refresh()
            if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
        } catch { }
    }
    $final = $null
    if (Test-Path -LiteralPath $StatusPath) {
        try { $final = Get-StatusRecord -Path $StatusPath } catch { }
    }
    $exitCode = $null
    try { $exitCode = $proc.ExitCode } catch { }
    return [pscustomobject]@{
        HelperPid = $proc.Id
        ExitCode  = $exitCode
        TimedOut  = $timedOut
        Initial   = $initial
        Final     = $final
        Observed  = @($observed.ToArray())
    }
}

function Assert-CommonInitial {
    param($Result, [int]$MainPid)
    Assert-True (-not $Result.TimedOut) 'helper timed out'
    Assert-True ($null -ne $Result.Initial) 'did not observe the initial status'
    $ij = $Result.Initial.Json
    Assert-True ((@($Result.Initial.Bytes | Select-Object -First 3) -join ',') -ne '239,187,191') 'initial status has BOM'
    Assert-True ($ij.state -eq 'running') ('initial state=' + $ij.state)
    Assert-True ($ij.phase -eq 'starting') ('initial phase=' + $ij.phase)
    Assert-True ($ij.message -eq 'helper-started') ('initial message=' + $ij.message)
    Assert-True ($ij.mainPid -eq $MainPid) 'initial mainPid mismatch'
    Assert-True ($ij.forced -eq $false) 'initial forced must be false'
    Assert-True ([string]$ij.updatedAt -match 'Z$') 'initial updatedAt must be ISO UTC'
    $dateParsed = [DateTime]::MinValue
    Assert-True ([DateTime]::TryParse([string]$ij.updatedAt, [ref]$dateParsed)) 'initial updatedAt not parseable'
    Assert-True (($ij.PSObject.Properties.Name -notcontains 'newPid')) 'initial status must not carry newPid'
}

function Get-LaunchedMarker {
    param([string]$StateDir, [int]$ExpectedPid = 0)
    if ($ExpectedPid -gt 0) {
        $path = Join-Path $StateDir ('launched-' + $ExpectedPid + '.txt')
        Assert-True (Test-Path -LiteralPath $path) ('launched marker missing: ' + $path)
        return [IO.File]::ReadAllText($path)
    }
    $files = @(Get-ChildItem -LiteralPath $StateDir -Filter 'launched-*.txt' -ErrorAction SilentlyContinue)
    Assert-True ($files.Count -ge 1) 'no launched marker was written'
    return [IO.File]::ReadAllText($files[0].FullName)
}

function Assert-ClearedLaunchEnv {
    param([string]$MarkerText, [string]$Label)
    foreach ($key in @('electronRunAsNode', 'subprocessRunner', 'nodeOptions', 'electronEnableLogging')) {
        Assert-True ($MarkerText -match ('(?m)^' + $key + '=<null>\r?$')) ($Label + ': injected env ' + $key + ' leaked into relaunched process')
    }
}

function Remove-RelaunchedDummy {
    param([int]$NewPid)
    if ($NewPid -le 0) { return }
    $p = Get-ProcessOrNull $NewPid
    if ($null -eq $p) { return }
    $pathOk = $false
    try { $pathOk = ($p.Path -eq $script:dummyExe) } catch { $pathOk = $false }
    if ($pathOk) {
        try { Stop-Process -Id $NewPid -Force -ErrorAction Stop } catch { }
        Start-Sleep -Milliseconds 150
    }
}

function Add-Pass {
    param([string]$Name, [string]$Evidence)
    [void]$script:results.Add([pscustomobject]@{ Name = $Name; Passed = $true; Evidence = $Evidence })
    Write-Host ('[PASS] ' + $Name + ' - ' + $Evidence)
}

$dummyCs = @'
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public static class Program
{
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetConsoleWindow();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AttachConsole(uint processId);

    private static string ExePath
    {
        get { return Process.GetCurrentProcess().MainModule.FileName; }
    }

    [STAThread]
    public static int Main(string[] args)
    {
        try
        {
            if (args.Length == 0) return RunLaunched();
            string mode = args[0];
            string dir = args.Length > 1 ? args[1] : Environment.GetEnvironmentVariable("DSH_SELFTEST_DUMMY_DIR");
            if (String.IsNullOrEmpty(dir)) return 10;
            Directory.CreateDirectory(dir);
            int pid = Process.GetCurrentProcess().Id;

            if (mode == "tree")
            {
                File.WriteAllText(Path.Combine(dir, "main.pid"), pid.ToString());
                Spawn("branch \"" + dir + "\"");
                Spawn("child \"" + dir + "\" \"child1\"");
                File.WriteAllText(Path.Combine(dir, "ready.flag"), pid.ToString());
                Thread.Sleep(60000);
                return 0;
            }
            if (mode == "branch")
            {
                File.WriteAllText(Path.Combine(dir, "branch.pid"), pid.ToString());
                Spawn("child \"" + dir + "\" \"grandchild\"");
                for (int i = 0; i < 200 && !File.Exists(Path.Combine(dir, "grandchild.pid")); i++) Thread.Sleep(20);
                File.WriteAllText(Path.Combine(dir, "branch-ready.flag"), pid.ToString());
                int branchLinger = 0;
                Int32.TryParse(Environment.GetEnvironmentVariable("DSH_SELFTEST_DUMMY_BRANCH_MS"), out branchLinger);
                if (branchLinger > 0) Thread.Sleep(branchLinger);
                else Thread.Sleep(60000);
                return 0;
            }
            if (mode == "child")
            {
                string label = args.Length > 2 ? args[2] : "child";
                File.WriteAllText(Path.Combine(dir, label + ".pid"), pid.ToString());
                int lateMs = 0;
                if (label == "grandchild") Int32.TryParse(Environment.GetEnvironmentVariable("DSH_SELFTEST_DUMMY_LATE_MS"), out lateMs);
                if (lateMs > 0)
                {
                    Thread.Sleep(lateMs);
                    Spawn("child \"" + dir + "\" \"latechild\"");
                    for (int i = 0; i < 200 && !File.Exists(Path.Combine(dir, "latechild.pid")); i++) Thread.Sleep(20);
                    File.WriteAllText(Path.Combine(dir, "late-ready.flag"), pid.ToString());
                }
                Thread.Sleep(60000);
                return 0;
            }
            if (mode == "window")
            {
                if (Environment.GetEnvironmentVariable("DSH_SELFTEST_DUMMY_SPAWN_LINGER") == "1")
                {
                    Spawn("child \"" + dir + "\" \"linger-child\"");
                    for (int i = 0; i < 200 && !File.Exists(Path.Combine(dir, "linger-child.pid")); i++) Thread.Sleep(20);
                }
                File.WriteAllText(Path.Combine(dir, "window.pid"), pid.ToString());
                Application.Run(new SignalForm(dir));
                return 0;
            }
            return 11;
        }
        catch (Exception ex)
        {
            try
            {
                string dir = Environment.GetEnvironmentVariable("DSH_SELFTEST_DUMMY_DIR");
                if (!String.IsNullOrEmpty(dir)) File.AppendAllText(Path.Combine(dir, "dummy-errors.txt"), ex.ToString() + "\r\n");
            }
            catch { }
            return 12;
        }
    }

    private static int RunLaunched()
    {
        string dir = Environment.GetEnvironmentVariable("DSH_SELFTEST_DUMMY_DIR");
        if (String.IsNullOrEmpty(dir)) return 20;
        Directory.CreateDirectory(dir);
        int pid = Process.GetCurrentProcess().Id;
        StringBuilder sb = new StringBuilder();
        sb.AppendLine("pid=" + pid);
        // Mirror Electron: attach to the parent's console unless told not to.
        if (Environment.GetEnvironmentVariable("ELECTRON_NO_ATTACH_CONSOLE") != "1")
        {
            AttachConsole(0xFFFFFFFF);
        }
        sb.AppendLine("consoleWindow=" + (GetConsoleWindow() == IntPtr.Zero ? "0" : "1"));
        AppendEnv(sb, "electronNoAttachConsole", "ELECTRON_NO_ATTACH_CONSOLE");
        AppendEnv(sb, "electronRunAsNode", "ELECTRON_RUN_AS_NODE");
        AppendEnv(sb, "subprocessRunner", "DSH_SUBPROCESS_RUNNER");
        AppendEnv(sb, "nodeOptions", "NODE_OPTIONS");
        AppendEnv(sb, "electronEnableLogging", "ELECTRON_ENABLE_LOGGING");
        File.WriteAllText(Path.Combine(dir, "launched-" + pid + ".txt"), sb.ToString());
        if (Environment.GetEnvironmentVariable("DSH_SELFTEST_DUMMY_EXIT") == "1") return 0;
        Thread.Sleep(30000);
        return 0;
    }

    private static void AppendEnv(StringBuilder sb, string label, string name)
    {
        string value = Environment.GetEnvironmentVariable(name);
        sb.AppendLine(label + "=" + (value == null ? "<null>" : value));
    }

    private static Process Spawn(string arguments)
    {
        ProcessStartInfo psi = new ProcessStartInfo();
        psi.FileName = ExePath;
        psi.Arguments = arguments;
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        return Process.Start(psi);
    }
}

public class SignalForm : Form
{
    private readonly string dir;

    public SignalForm(string stateDir)
    {
        dir = stateDir;
        Text = "Easy2Restart self-test dummy";
        ShowInTaskbar = false;
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        Location = new Point(-32000, -32000);
        Size = new Size(120, 40);
    }

    protected override void OnShown(EventArgs e)
    {
        base.OnShown(e);
        File.WriteAllText(Path.Combine(dir, "window-ready.flag"), "ready");
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == 0x0011)
        {
            // WM_QUERYENDSESSION: agree to end the session.
            m.Result = new IntPtr(1);
            return;
        }
        if (m.Msg == 0x0016)
        {
            // WM_ENDSESSION: only exit when wParam says the session is ending.
            if (m.WParam != IntPtr.Zero)
            {
                try { File.WriteAllText(Path.Combine(dir, "endsession.received"), DateTime.UtcNow.ToString("o")); } catch { }
                Environment.Exit(0);
            }
            m.Result = IntPtr.Zero;
            return;
        }
        base.WndProc(ref m);
    }
}
'@

function Test-GracefulClean {
    $p = New-CasePaths 'graceful-clean'
    Set-CaseEnvironment -StateDir $p.StateDir -GraceMs 1800 -LaunchMs 700
    $dummy = Start-DummyWindow -StateDir $p.StateDir -SpawnLinger $false
    $res = Invoke-HelperObserved -MainPid $dummy.Main -ExePath $script:dummyExe -StatusPath $p.Status -LogPath $p.Log
    Assert-CommonInitial -Result $res -MainPid $dummy.Main
    Assert-True ($res.ExitCode -eq 0) ('exitCode=' + $res.ExitCode)
    $final = $res.Final.Json
    Assert-True ($final.state -eq 'success' -and $final.phase -eq 'complete') ('final=' + $res.Final.Text)
    Assert-True ($final.forced -eq $false) 'graceful clean restart must keep forced=false'
    $newPid = [int]$final.newPid
    Assert-True ($newPid -gt 1) 'success status must include newPid'
    Assert-True (Test-Path -LiteralPath (Join-Path $p.StateDir 'endsession.received')) 'dummy never received WM_ENDSESSION'
    Assert-True ($null -eq (Get-ProcessOrNull $dummy.Main)) 'old dummy window process must be gone'
    $log = [IO.File]::ReadAllText($p.Log)
    Assert-True ($log -match 'WM_QUERYENDSESSION/WM_ENDSESSION target-only request: enumOk=True;windows=[1-9][0-9]*;accepted=[1-9][0-9]*;endPosted=[1-9][0-9]*') 'native session-end signal was not accepted/posted'
    Assert-True ($log -match 'graceful wait finished: mainStillAlive=False') 'helper did not observe graceful exit'
    Assert-True ($log -match 'graceful exit verified: original main and all recorded descendants have ended') 'graceful verification missing'
    Assert-True ($log -notmatch 'Stop-Process -Force issued') 'clean graceful path must not force-stop anything'
    Assert-True ($log -match ('success: newPid=' + $newPid + ' forced=False')) 'log missing success line'
    $marker = Get-LaunchedMarker -StateDir $p.StateDir -ExpectedPid $newPid
    Assert-True ($marker -match '(?m)^consoleWindow=0\r?$') 'relaunched dummy inherited the helper console'
    Assert-True ($marker -match '(?m)^electronNoAttachConsole=1\r?$') 'relaunched dummy must carry ELECTRON_NO_ATTACH_CONSOLE=1'
    Assert-ClearedLaunchEnv -MarkerText $marker -Label 'graceful-clean'
    Assert-True ($null -ne (Get-ProcessOrNull $newPid)) 'relaunched dummy is not alive'
    Remove-RelaunchedDummy -NewPid $newPid
    Add-Pass 'graceful-clean' ('WM_QUERYENDSESSION accepted, WM_ENDSESSION posted to dummy window; dummy self-exited; forced=false; newPid=' + $newPid + '; injected env cleared')
}

function Test-ForcedTree {
    $p = New-CasePaths 'forced-tree'
    Set-CaseEnvironment -StateDir $p.StateDir -GraceMs 1200 -LaunchMs 800
    $tree = Start-DummyTree -StateDir $p.StateDir
    $res = Invoke-HelperObserved -MainPid $tree.Main -ExePath $script:dummyExe -StatusPath $p.Status -LogPath $p.Log
    Assert-CommonInitial -Result $res -MainPid $tree.Main
    Assert-True ($res.ExitCode -eq 0) ('exitCode=' + $res.ExitCode)
    $final = $res.Final.Json
    Assert-True ($final.state -eq 'success' -and $final.phase -eq 'complete') ('final=' + $res.Final.Text)
    Assert-True ($final.forced -eq $true) 'windowless dummy must time out and force=true'
    $newPid = [int]$final.newPid
    Assert-True ($newPid -gt 1) 'success status must include newPid'
    foreach ($id in @($tree.Main, $tree.Branch, $tree.Grandchild, $tree.Child)) {
        Assert-True ($null -eq (Get-ProcessOrNull $id)) ('old dummy tree process still alive: ' + $id)
    }
    $log = [IO.File]::ReadAllText($p.Log)
    Assert-True ($log -match 'WM_QUERYENDSESSION/WM_ENDSESSION target-only request: enumOk=True;windows=0;accepted=0;endPosted=0') 'windowless dummy should have zero target windows'
    Assert-True ($log -match 'graceful wait finished: mainStillAlive=True') 'grace period did not observe live main'
    Assert-True ($log -match 'escalating to forced cleanup: reason=graceful-timeout-killing-tree') 'missing forced escalation reason'
    $idxGrand = $log.IndexOf('Stop-Process -Force issued pid=' + $tree.Grandchild + ' depth=2')
    $idxBranch = $log.IndexOf('Stop-Process -Force issued pid=' + $tree.Branch + ' depth=1')
    $idxChild = $log.IndexOf('Stop-Process -Force issued pid=' + $tree.Child + ' depth=1')
    $idxMain = $log.IndexOf('Stop-Process -Force issued pid=' + $tree.Main + ' depth=0')
    Assert-True ($idxGrand -ge 0 -and $idxBranch -ge 0 -and $idxChild -ge 0 -and $idxMain -ge 0) ('force log missing pids/depths: grand=' + $idxGrand + ' branch=' + $idxBranch + ' child=' + $idxChild + ' main=' + $idxMain)
    Assert-True ($idxGrand -lt $idxBranch -and $idxBranch -lt $idxMain -and $idxChild -lt $idxMain) 'stop order was not deepest-first (grandchild before branch/child before main)'
    Assert-True ($log -match ('success: newPid=' + $newPid + ' forced=True')) 'log missing success line'
    $marker = Get-LaunchedMarker -StateDir $p.StateDir -ExpectedPid $newPid
    Assert-ClearedLaunchEnv -MarkerText $marker -Label 'forced-tree'
    Assert-True ($null -ne (Get-ProcessOrNull $newPid)) 'relaunched dummy is not alive'
    Remove-RelaunchedDummy -NewPid $newPid
    Add-Pass 'forced-timeout-tree' ('windowless tree of 4 PIDs; graceful timeout; forced=true; log confirms grandchild(depth2) before branch/child(depth1) before main(depth0); all old PIDs gone; newPid=' + $newPid)
}

function Test-GracefulLingeringChild {
    $p = New-CasePaths 'graceful-linger'
    Set-CaseEnvironment -StateDir $p.StateDir -GraceMs 2000 -LaunchMs 700
    $dummy = Start-DummyWindow -StateDir $p.StateDir -SpawnLinger $true
    $res = Invoke-HelperObserved -MainPid $dummy.Main -ExePath $script:dummyExe -StatusPath $p.Status -LogPath $p.Log
    Assert-CommonInitial -Result $res -MainPid $dummy.Main
    Assert-True ($res.ExitCode -eq 0) ('exitCode=' + $res.ExitCode)
    $final = $res.Final.Json
    Assert-True ($final.state -eq 'success' -and $final.phase -eq 'complete') ('final=' + $res.Final.Text)
    Assert-True ($final.forced -eq $true) 'lingering descendant must make forced=true'
    $newPid = [int]$final.newPid
    Assert-True (Test-Path -LiteralPath (Join-Path $p.StateDir 'endsession.received')) 'dummy never received WM_ENDSESSION'
    Assert-True ($null -eq (Get-ProcessOrNull $dummy.Main)) 'old dummy main must have exited gracefully'
    Assert-True ($null -eq (Get-ProcessOrNull $dummy.Linger)) 'lingering dummy child was not cleaned'
    $log = [IO.File]::ReadAllText($p.Log)
    Assert-True ($log -match 'graceful wait finished: mainStillAlive=False') 'main should exit gracefully'
    Assert-True ($log -match 'escalating to forced cleanup: reason=graceful-exit-left-descendants') 'wrong escalation reason; log=' + $log
    Assert-True ($log.IndexOf('Stop-Process -Force issued pid=' + $dummy.Linger + ' depth=1') -ge 0) 'lingering child not force-stopped at depth 1'
    Assert-True ($log.IndexOf('Stop-Process -Force issued pid=' + $dummy.Main + ' depth=0') -lt 0) 'helper should not force-stop the already exited main'
    Assert-True ($log -match ('success: newPid=' + $newPid + ' forced=True')) 'log missing success line'
    $marker = Get-LaunchedMarker -StateDir $p.StateDir -ExpectedPid $newPid
    Assert-ClearedLaunchEnv -MarkerText $marker -Label 'graceful-linger'
    Remove-RelaunchedDummy -NewPid $newPid
    Add-Pass 'graceful-main-lingering-descendant' ('main self-exited on WM_ENDSESSION; only orphan child PID ' + $dummy.Linger + ' force-stopped at depth1; forced=true; newPid=' + $newPid)
}

function Test-ReparentedLateChild {
    # Regression: branch exits after the helper's initial snapshot, orphaning
    # grandchild; grandchild then spawns latechild after the grace period.
    # Root-only tree walks miss this new descendant. Tracked-node multi-source
    # traversal plus the fresh verification expansion must find and stop it.
    $p = New-CasePaths 'reparented-late-child'
    Set-CaseEnvironment -StateDir $p.StateDir -GraceMs 5000 -LaunchMs 800
    $tree = Start-DummyTree -StateDir $p.StateDir -BranchMs 3500 -LateMs 4200
    $res = Invoke-HelperObserved -MainPid $tree.Main -ExePath $script:dummyExe -StatusPath $p.Status -LogPath $p.Log -TimeoutMs 30000
    Assert-CommonInitial -Result $res -MainPid $tree.Main
    Assert-True ($res.ExitCode -eq 0) ('exitCode=' + $res.ExitCode + ' status=' + $res.Final.Text)
    $final = $res.Final.Json
    Assert-True ($final.state -eq 'success' -and $final.phase -eq 'complete') ('final=' + $res.Final.Text)
    Assert-True ($final.forced -eq $true) 'late subtree regression must go through forced cleanup'
    $newPid = [int]$final.newPid
    Assert-True ($newPid -gt 1) 'success status must include newPid'
    Assert-True (Wait-ForFile (Join-Path $p.StateDir 'late-ready.flag') 100) 'late child was never spawned; test timing did not exercise the regression'
    $latePid = Read-PidFile (Join-Path $p.StateDir 'latechild.pid')
    Assert-True ($latePid -gt 1 -and $latePid -ne $tree.Grandchild) 'invalid latechild pid'
    foreach ($id in @($tree.Main, $tree.Branch, $tree.Grandchild, $tree.Child, $latePid)) {
        Assert-True ($null -eq (Get-ProcessOrNull $id)) ('old dummy process still alive after late-child cleanup: ' + $id)
    }
    $log = [IO.File]::ReadAllText($p.Log)
    $initialLine = [regex]::Match($log, '(?m)^.*initial snapshot:.*$').Value
    Assert-True ($initialLine.Length -gt 0) 'missing initial snapshot log'
    $trackedPart = (($initialLine -split 'trackedPids=', 2)[1]).Trim()
    Assert-True (@($trackedPart -split ',' ) -contains [string]$tree.Grandchild) ('initial snapshot did not track grandchild PID ' + $tree.Grandchild + ' before its parent exited; log line=' + $initialLine)
    Assert-True ($log -match 'graceful wait finished: mainStillAlive=True') 'main should remain alive through grace period'
    Assert-True ($log -match 'escalating to forced cleanup: reason=graceful-timeout-killing-tree') 'missing forced escalation'
    $idxLate = $log.IndexOf('Stop-Process -Force issued pid=' + $latePid + ' depth=2')
    $idxGrand = $log.IndexOf('Stop-Process -Force issued pid=' + $tree.Grandchild + ' depth=1')
    $idxMain = $log.IndexOf('Stop-Process -Force issued pid=' + $tree.Main + ' depth=0')
    Assert-True ($idxLate -ge 0) ('late reparented descendant was not re-discovered/tracked at depth2; latePid=' + $latePid + ' log=' + $log)
    Assert-True ($idxGrand -ge 0) 'grandchild not stopped at depth1'
    Assert-True ($idxLate -lt $idxGrand -and $idxGrand -lt $idxMain) 'late descendant/grandchild/main stop order is wrong'
    Assert-True ($log -notmatch ('Stop-Process -Force issued pid=' + $tree.Branch + ' depth=')) 'branch had already exited and should not be force-stopped'
    Assert-True ($log -match ('success: newPid=' + $newPid + ' forced=True')) 'log missing success line'
    $marker = Get-LaunchedMarker -StateDir $p.StateDir -ExpectedPid $newPid
    Assert-ClearedLaunchEnv -MarkerText $marker -Label 'reparented-late-child'
    Assert-True ($null -ne (Get-ProcessOrNull $newPid)) 'relaunched dummy is not alive'
    Remove-RelaunchedDummy -NewPid $newPid
    Add-Pass 'reparented-late-child' ('branch exited after initial tracking; tracked orphan grandchild PID ' + $tree.Grandchild + ' spawned latechild PID ' + $latePid + '; fresh multi-source tree discovered it and stopped depth2->depth1->depth0; all old PIDs gone; newPid=' + $newPid)
}

function Test-ImmediateExitFailure {
    $p = New-CasePaths 'launch-immediate-exit'
    Set-CaseEnvironment -StateDir $p.StateDir -GraceMs 1000 -LaunchMs 500 -ImmediateExit $true
    $res = Invoke-HelperObserved -MainPid 2147483000 -ExePath $script:dummyExe -StatusPath $p.Status -LogPath $p.Log
    Assert-CommonInitial -Result $res -MainPid 2147483000
    Assert-True ($res.ExitCode -eq 1) ('exitCode=' + $res.ExitCode)
    $final = $res.Final.Json
    Assert-True ($final.state -eq 'failed' -and $final.phase -eq 'launching') ('final=' + $res.Final.Text)
    Assert-True ($final.forced -eq $false) 'no target was killed in this case'
    Assert-True ($final.message -match 'new process exited before verification') ('message=' + $final.message)
    Assert-True ($final.PSObject.Properties.Name -notcontains 'newPid') 'failed status must not report newPid'
    $marker = Get-LaunchedMarker -StateDir $p.StateDir
    $markerPid = 0
    if ($marker -match '(?m)^pid=(\d+)') { $markerPid = [int]$Matches[1] }
    Assert-True ($markerPid -gt 1) 'launched marker lacked pid'
    Assert-ClearedLaunchEnv -MarkerText $marker -Label 'immediate-exit'
    Assert-True ($null -eq (Get-ProcessOrNull $markerPid)) 'immediate-exit dummy should be gone'
    $log = [IO.File]::ReadAllText($p.Log)
    Assert-True ($log -match 'FAILED phase=launching forced=False: new process exited before verification') 'log missing launch verification failure'
    Assert-True ($log -match 'test dialog suppression active; native failure dialog skipped') 'failure handler did not reach native dialog call site'
    Add-Pass 'launch-immediate-exit-failure' ('launched dummy exited early; exit=1; state=failed phase=launching forced=false; failure reached dialog call site (suppressed in test)')
}

function Test-MissingExeAfterTreeCleanup {
    $p = New-CasePaths 'missing-exe-after-tree'
    Set-CaseEnvironment -StateDir $p.StateDir -GraceMs 1100 -LaunchMs 500
    $tree = Start-DummyTree -StateDir $p.StateDir
    $missingExe = Join-Path $p.Dir 'does-not-exist.exe'
    $res = Invoke-HelperObserved -MainPid $tree.Main -ExePath $missingExe -StatusPath $p.Status -LogPath $p.Log
    Assert-CommonInitial -Result $res -MainPid $tree.Main
    Assert-True ($res.ExitCode -eq 1) ('exitCode=' + $res.ExitCode)
    $final = $res.Final.Json
    Assert-True ($final.state -eq 'failed' -and $final.phase -eq 'launching') ('final=' + $res.Final.Text)
    Assert-True ($final.forced -eq $true) 'tree cleanup force flag must be preserved in failed status'
    Assert-True ($final.message -match 'executable not found') ('message=' + $final.message)
    Assert-True ($final.PSObject.Properties.Name -notcontains 'newPid') 'failed status must not include newPid'
    foreach ($id in @($tree.Main, $tree.Branch, $tree.Grandchild, $tree.Child)) {
        Assert-True ($null -eq (Get-ProcessOrNull $id)) ('old dummy process alive after failed relaunch: ' + $id)
    }
    $log = [IO.File]::ReadAllText($p.Log)
    Assert-True ($log -match 'all original targets ended; launching new instance \(forced=True\)') 'tree was not fully cleaned before launch validation'
    Assert-True ($log -match 'FAILED phase=launching forced=True: executable not found:') 'log missing executable-not-found failure'
    Assert-True ($log -match 'test dialog suppression active; native failure dialog skipped') 'failure handler did not reach native dialog call site'
    Assert-True (-not $log.Contains('LaunchDetached exe=')) 'launcher must not be invoked for missing exe'
    Add-Pass 'failed-relaunch-after-forced-cleanup' ('forced tree cleanup verified before launch; missing exe produced exit=1, state=failed phase=launching forced=true; no launch attempt and no new instance')
}

function Test-ProtectedAncestorRefusal {
    $p = New-CasePaths 'protected-ancestor'
    Set-CaseEnvironment -StateDir $p.StateDir -GraceMs 1000 -LaunchMs 500
    $selfPid = [int]$PID
    $res = Invoke-HelperObserved -MainPid $selfPid -ExePath $script:dummyExe -StatusPath $p.Status -LogPath $p.Log
    Assert-CommonInitial -Result $res -MainPid $selfPid
    Assert-True ($res.ExitCode -eq 1) ('exitCode=' + $res.ExitCode)
    $final = $res.Final.Json
    Assert-True ($final.state -eq 'failed' -and $final.phase -eq 'starting') ('final=' + $res.Final.Text)
    Assert-True ($final.message -match 'refusing to target helper or one of its ancestors') ('message=' + $final.message)
    Assert-True ($null -ne (Get-ProcessOrNull $selfPid)) 'selftest harness process must still be alive'
    $log = [IO.File]::ReadAllText($p.Log)
    Assert-True ($log -notmatch 'WM_QUERYENDSESSION') 'helper must not send graceful signals to an ancestor'
    Assert-True ($log -notmatch 'Stop-Process') 'helper must not terminate an ancestor'
    Add-Pass 'protected-ancestor-refusal' ('mainPid=selftest ancestor PID; helper exited 1 at starting phase with refusal; no native signal or Stop-Process logged; selftest still alive')
}

function Test-DefaultTiming {
    $p = New-CasePaths 'default-timing'
    Set-OrClearEnv 'DSH_EASY2RESTART_TEST_GRACEFUL_MS' $null
    Set-OrClearEnv 'DSH_EASY2RESTART_TEST_LAUNCH_MS' $null
    Set-OrClearEnv 'DSH_EASY2RESTART_TEST_KILL_ROUNDS' $null
    Set-OrClearEnv 'DSH_EASY2RESTART_TEST_OVERALL_MS' $null
    Set-OrClearEnv 'DSH_EASY2RESTART_TEST_NO_DIALOG' '1'
    Set-OrClearEnv 'DSH_SELFTEST_DUMMY_DIR' $p.StateDir
    Set-OrClearEnv 'ELECTRON_RUN_AS_NODE' $null
    Set-OrClearEnv 'DSH_SUBPROCESS_RUNNER' $null
    Set-OrClearEnv 'NODE_OPTIONS' $null
    Set-OrClearEnv 'ELECTRON_ENABLE_LOGGING' $null
    $tree = Start-DummyTree -StateDir $p.StateDir
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $res = Invoke-HelperObserved -MainPid $tree.Main -ExePath $script:dummyExe -StatusPath $p.Status -LogPath $p.Log -TimeoutMs 30000
    $sw.Stop()
    Assert-CommonInitial -Result $res -MainPid $tree.Main
    Assert-True ($res.ExitCode -eq 0) ('exitCode=' + $res.ExitCode)
    $final = $res.Final.Json
    Assert-True ($final.state -eq 'success' -and $final.phase -eq 'complete') ('final=' + $res.Final.Text)
    Assert-True ($final.forced -eq $true) 'default timing tree should require force'
    $newPid = [int]$final.newPid
    Assert-True ($newPid -gt 1) 'default timing success must include newPid'
    foreach ($id in @($tree.Main, $tree.Branch, $tree.Grandchild, $tree.Child)) {
        Assert-True ($null -eq (Get-ProcessOrNull $id)) ('old dummy process still alive: ' + $id)
    }
    $elapsedMs = $sw.ElapsedMilliseconds
    Assert-True ($elapsedMs -ge 13500) ('production defaults elapsed too short: ' + $elapsedMs + 'ms')
    $log = [IO.File]::ReadAllText($p.Log)
    Assert-True ($log -match 'gracefulWaitMs=10000 launchWaitMs=3000 cleanupRounds=4') 'production default timings were not used'
    Assert-True ($log -match 'graceful wait finished: mainStillAlive=True') 'default 10s wait did not finish with a live dummy'
    Assert-True ($log -match ('success: newPid=' + $newPid + ' forced=True')) 'default timing success log missing'
    Remove-RelaunchedDummy -NewPid $newPid
    Add-Pass 'production-default-timing' ('no timing overrides: helper waited 10s grace then 3s launch verification; total ' + [Math]::Round($sw.Elapsed.TotalSeconds, 2) + 's; newPid=' + $newPid)
}

$exitCode = 0
try {
    [void][IO.Directory]::CreateDirectory($script:testRoot)
    Assert-True (Test-Path -LiteralPath $script:helper) ('helper not found: ' + $script:helper)

    $cscCandidates = @(
        (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
        (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
    )
    $csc = $null
    foreach ($candidate in $cscCandidates) { if (Test-Path -LiteralPath $candidate) { $csc = $candidate; break } }
    Assert-True ($null -ne $csc) 'C# compiler csc.exe not found'
    $fwDir = [IO.Path]::GetDirectoryName($csc)
    $winforms = Join-Path $fwDir 'System.Windows.Forms.dll'
    $drawing = Join-Path $fwDir 'System.Drawing.dll'
    [IO.File]::WriteAllText($script:dummySourcePath, $dummyCs, $script:utf8NoBom)
    $compileArgs = @('/nologo', '/target:winexe', ('/out:' + $script:dummyExe), ('/r:' + $winforms), ('/r:' + $drawing), $script:dummySourcePath)
    & $csc @compileArgs
    Assert-True ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $script:dummyExe)) 'dummy fixture compilation failed'
    Write-Host ('[INFO] helper=' + $script:helper)
    Write-Host ('[INFO] isolated dummy=' + $script:dummyExe)

    $cases = @(
        @{ Name = 'graceful-clean'; Fn = 'Test-GracefulClean' },
        @{ Name = 'forced-tree'; Fn = 'Test-ForcedTree' },
        @{ Name = 'reparented-late-child'; Fn = 'Test-ReparentedLateChild' },
        @{ Name = 'graceful-linger'; Fn = 'Test-GracefulLingeringChild' },
        @{ Name = 'launch-immediate-exit'; Fn = 'Test-ImmediateExitFailure' },
        @{ Name = 'missing-exe-after-tree'; Fn = 'Test-MissingExeAfterTreeCleanup' },
        @{ Name = 'protected-ancestor'; Fn = 'Test-ProtectedAncestorRefusal' }
    )
    if ($IncludeDefaultTiming) {
        $cases += @{ Name = 'default-timing'; Fn = 'Test-DefaultTiming' }
    }
    $expectedTotal = $cases.Count
    foreach ($case in $cases) {
        try {
            & $case.Fn
        } catch {
            $msg = $_.Exception.Message
            [void]$script:results.Add([pscustomobject]@{ Name = $case.Name; Passed = $false; Evidence = $msg })
            Write-Host ('[FAIL] ' + $case.Name + ' - ' + $msg)
            $exitCode = 1
        } finally {
            Stop-AllDummyProcesses
        }
    }
} catch {
    $exitCode = 1
    Write-Host ('[FATAL] ' + $_.Exception.Message)
} finally {
    Stop-AllDummyProcesses
    foreach ($name in $script:envNames) {
        $saved = $script:savedEnv[$name]
        if ($null -eq $saved) { [Environment]::SetEnvironmentVariable($name, $null, 'Process') } else { [Environment]::SetEnvironmentVariable($name, $saved, 'Process') }
    }
    try { if (Test-Path -LiteralPath $script:testRoot) { Remove-Item -LiteralPath $script:testRoot -Recurse -Force -ErrorAction SilentlyContinue } } catch { }
}

$passed = @($script:results | Where-Object { $_.Passed }).Count
$total = $script:results.Count
$expected = 0
if ($null -ne $expectedTotal) { $expected = [int]$expectedTotal }
Write-Host ('SUMMARY passed=' + $passed + ' total=' + $total + ' expected=' + $expected)
if ($expected -lt 6 -or $passed -ne $expected -or $total -ne $expected) { $exitCode = 1 }
exit $exitCode
