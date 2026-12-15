[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][ValidateRange(1, 2147483647)][int]$MainPid,
    [Parameter(Mandatory = $true)][ValidateNotNullOrEmpty()][string]$ExePath,
    [Parameter(Mandatory = $true)][ValidateNotNullOrEmpty()][string]$StatusPath,
    [Parameter(Mandatory = $true)][ValidateNotNullOrEmpty()][string]$LogPath
)

# Easy2Restart Windows restart helper.
# Launched by Task Scheduler outside the DSH process tree.
#
# Strategy: best-effort graceful Electron session-end, bounded wait, then
# deepest-first forced termination of the original process tree, then launch.
# This cannot guarantee lossless shutdown of an arbitrary Electron renderer.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$script:Phase = 'starting'
$script:Forced = $false
$script:DialogShown = $false
$script:RootTicks = [long]0
$script:Tracked = @{}
$script:ProtectedPids = @{}
$script:NativeLoaded = $false

function Get-TestIntEnvironment {
    param([string]$Name, [int]$DefaultValue, [int]$Minimum, [int]$Maximum)
    # Test-only timing hooks. Production runs use the defaults (10s, 3s, 60s).
    $raw = [Environment]::GetEnvironmentVariable($Name, 'Process')
    if ([string]::IsNullOrWhiteSpace($raw)) { return $DefaultValue }
    $parsed = 0
    if ([int]::TryParse($raw, [ref]$parsed) -and $parsed -ge $Minimum -and $parsed -le $Maximum) {
        return $parsed
    }
    return $DefaultValue
}

$script:GracefulWaitMs = Get-TestIntEnvironment 'DSH_EASY2RESTART_TEST_GRACEFUL_MS' 10000 1 30000
$script:LaunchWaitMs = Get-TestIntEnvironment 'DSH_EASY2RESTART_TEST_LAUNCH_MS' 3000 1 15000
$script:CleanupRounds = Get-TestIntEnvironment 'DSH_EASY2RESTART_TEST_KILL_ROUNDS' 4 1 8
$script:OverallDeadline = [DateTime]::UtcNow.AddMilliseconds(
    (Get-TestIntEnvironment 'DSH_EASY2RESTART_TEST_OVERALL_MS' 60000 5000 120000)
)

function Get-IsoNow {
    return [DateTime]::UtcNow.ToString('o')
}

function Write-Log {
    param([string]$Message)
    try {
        $fullLog = [IO.Path]::GetFullPath($LogPath)
        $dir = [IO.Path]::GetDirectoryName($fullLog)
        if (-not [string]::IsNullOrEmpty($dir) -and -not [IO.Directory]::Exists($dir)) {
            [void][IO.Directory]::CreateDirectory($dir)
        }
        $line = '[' + (Get-IsoNow) + '] [helper pid=' + $PID + '] ' + $Message + "`r`n"
        [IO.File]::AppendAllText($fullLog, $line, $script:Utf8NoBom)
    } catch {
        # Logging must never take down the restart helper.
    }
}

function Write-Status {
    param(
        [Parameter(Mandatory = $true)][string]$State,
        [Parameter(Mandatory = $true)][string]$Phase,
        [Parameter(Mandatory = $true)][string]$Message,
        [bool]$Forced = $false,
        [int]$NewPid = 0
    )

    $payload = [ordered]@{
        state     = $State
        phase     = $Phase
        message   = $Message
        updatedAt = (Get-IsoNow)
        mainPid   = $MainPid
        forced    = [bool]$Forced
    }
    if ($NewPid -gt 0) { $payload['newPid'] = $NewPid }

    $json = $payload | ConvertTo-Json -Depth 4 -Compress
    $fullStatus = [IO.Path]::GetFullPath($StatusPath)
    $dir = [IO.Path]::GetDirectoryName($fullStatus)
    if (-not [string]::IsNullOrEmpty($dir) -and -not [IO.Directory]::Exists($dir)) {
        [void][IO.Directory]::CreateDirectory($dir)
    }

    $suffix = $PID.ToString() + '-' + [Guid]::NewGuid().ToString('N')
    $tmp = $fullStatus + '.tmp-' + $suffix
    $backup1 = $fullStatus + '.bak-' + $suffix
    $backup2 = $fullStatus + '.bak2-' + $suffix
    try {
        [IO.File]::WriteAllText($tmp, $json, $script:Utf8NoBom)
        try {
            if ([IO.File]::Exists($fullStatus)) {
                # A real backup path avoids PowerShell converting a null
                # string argument to an invalid empty path.
                [IO.File]::Replace($tmp, $fullStatus, $backup1)
            } else {
                [IO.File]::Move($tmp, $fullStatus)
            }
        } catch [System.IO.IOException] {
            # Retry once for transient sharing/replace races, then let real
            # errors propagate so the outer failure handler can report them.
            Start-Sleep -Milliseconds 25
            if ([IO.File]::Exists($fullStatus)) {
                [IO.File]::Replace($tmp, $fullStatus, $backup2)
            } else {
                [IO.File]::Move($tmp, $fullStatus)
            }
        }
    } finally {
        foreach ($leftover in @($tmp, $backup1, $backup2)) {
            if ([IO.File]::Exists($leftover)) {
                try { [IO.File]::Delete($leftover) } catch { }
            }
        }
    }
}

function Show-FailureDialog {
    param([string]$Message)
    if ([Environment]::GetEnvironmentVariable('DSH_EASY2RESTART_TEST_NO_DIALOG', 'Process') -eq '1') {
        Write-Log 'test dialog suppression active; native failure dialog skipped'
        return
    }
    try {
        Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
        [void][System.Windows.Forms.MessageBox]::Show(
            $Message,
            'DeepSeek Harness restart failed',
            [System.Windows.Forms.MessageBoxButtons]::OK,
            [System.Windows.Forms.MessageBoxIcon]::Error
        )
    } catch {
        Write-Log ('unable to show native failure dialog: ' + $_.Exception.Message)
    }
}

$script:NativeSource = @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class DshEasy2RestartNative
{
    private const uint WM_QUERYENDSESSION = 0x0011;
    private const uint WM_ENDSESSION = 0x0016;
    private const uint SMTO_BLOCK = 0x0001;
    private const uint SMTO_ABORTIFHUNG = 0x0002;

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessageTimeout(
        IntPtr hWnd,
        uint message,
        UIntPtr wParam,
        IntPtr lParam,
        uint flags,
        uint timeout,
        out UIntPtr result);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool PostMessage(IntPtr hWnd, uint message, UIntPtr wParam, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcess(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    public static int LaunchDetached(string exePath, string workDir)
    {
        if (String.IsNullOrEmpty(exePath) || !File.Exists(exePath))
            throw new FileNotFoundException("executable not found", exePath);

        STARTUPINFO si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        PROCESS_INFORMATION pi;
        const uint DETACHED_PROCESS = 0x00000008;
        const uint CREATE_NEW_PROCESS_GROUP = 0x00000200;
        StringBuilder commandLine = new StringBuilder("\"" + exePath + "\"");

        bool ok = CreateProcess(
            exePath, commandLine, IntPtr.Zero, IntPtr.Zero, false,
            DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP, IntPtr.Zero, workDir, ref si, out pi);
        if (!ok)
        {
            int error = Marshal.GetLastWin32Error();
            throw new Win32Exception(error, "detached launch failed: " + new Win32Exception(error).Message);
        }
        try
        {
            return pi.dwProcessId;
        }
        finally
        {
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
        }
    }

    public static string RequestSessionEnd(int targetPid, int perWindowTimeoutMs)
    {
        if (targetPid <= 0) return "invalid-pid";

        int found = 0;
        int accepted = 0;
        int posted = 0;
        int queryFailed = 0;
        int vetoed = 0;
        int postFailed = 0;
        bool enumOk = false;

        try
        {
            enumOk = EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                uint windowPid;
                GetWindowThreadProcessId(hWnd, out windowPid);
                if (windowPid != unchecked((uint)targetPid)) return true;

                found++;
                UIntPtr queryResult;
                uint flags = SMTO_ABORTIFHUNG | SMTO_BLOCK;
                uint timeout = perWindowTimeoutMs > 0 ? (uint)perWindowTimeoutMs : 1000u;
                IntPtr sent = SendMessageTimeout(
                    hWnd, WM_QUERYENDSESSION, UIntPtr.Zero, IntPtr.Zero, flags, timeout, out queryResult);

                if (sent == IntPtr.Zero)
                {
                    queryFailed++;
                    return true;
                }
                if (queryResult.ToUInt64() == 0)
                {
                    vetoed++;
                    return true;
                }

                accepted++;
                if (PostMessage(hWnd, WM_ENDSESSION, new UIntPtr(1u), IntPtr.Zero))
                {
                    posted++;
                }
                else
                {
                    postFailed++;
                }
                return true;
            }, IntPtr.Zero);
        }
        catch (Exception ex)
        {
            return "native-exception:" + ex.GetType().Name;
        }

        return string.Format(
            "enumOk={0};windows={1};accepted={2};endPosted={3};queryFailed={4};vetoed={5};postFailed={6}",
            enumOk ? "true" : "false", found, accepted, posted, queryFailed, vetoed, postFailed);
    }
}
'@

function Initialize-Native {
    if (-not ('DshEasy2RestartNative' -as [type])) {
        Add-Type -TypeDefinition $script:NativeSource -Language CSharp -ErrorAction Stop
    }
    $script:NativeLoaded = $true
}

function Try-RequestSessionEnd {
    param([int]$TargetPid, [int]$PerWindowTimeoutMs = 1000)
    try {
        if (-not $script:NativeLoaded) { Initialize-Native }
        # Only windows whose owning process is TargetPid are touched.
        return [DshEasy2RestartNative]::RequestSessionEnd($TargetPid, $PerWindowTimeoutMs)
    } catch {
        Write-Log ('graceful signal unavailable: ' + $_.Exception.Message)
        return 'unavailable'
    }
}

function Get-ProcessSnapshot {
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            $items = Get-CimInstance -ClassName Win32_Process -ErrorAction Stop
            $map = @{}
            foreach ($p in $items) {
                $procId = [int]$p.ProcessId
                if ($procId -le 0) { continue }
                $ticks = [long]0
                if ($null -ne $p.CreationDate) {
                    try { $ticks = ([DateTime]$p.CreationDate).ToUniversalTime().Ticks } catch { $ticks = [long]0 }
                }
                $map[$procId] = [pscustomobject]@{
                    ProcessId       = $procId
                    ParentProcessId = [int]$p.ParentProcessId
                    Name            = [string]$p.Name
                    CreationTicks   = $ticks
                }
            }
            return $map
        } catch {
            if ($attempt -eq 3) { throw }
            Start-Sleep -Milliseconds 150
        }
    }
}

function Get-HelperProtectedPids {
    param([hashtable]$Snapshot)
    $set = @{}
    $cur = [int]$PID
    $guard = 0
    while ($cur -gt 0 -and $guard -lt 128) {
        if ($set.ContainsKey($cur)) { break }
        $set[$cur] = $true
        if (-not $Snapshot.ContainsKey($cur)) { break }
        $parent = [int]$Snapshot[$cur].ParentProcessId
        if ($parent -le 0 -or $parent -eq $cur) { break }
        $cur = $parent
        $guard++
    }
    return $set
}

function Add-TrackedProcess {
    param($Row)
    if ($null -eq $Row) { return }
    $id = [int]$Row.ProcessId
    if ($id -le 1) { return }
    if ($script:ProtectedPids.ContainsKey($id)) { return }
    if (-not $script:Tracked.ContainsKey($id)) {
        $script:Tracked[$id] = [long]$Row.CreationTicks
        return
    }
    $known = [long]$script:Tracked[$id]
    if ($known -eq 0 -and [long]$Row.CreationTicks -gt 0) {
        $script:Tracked[$id] = [long]$Row.CreationTicks
    }
}

function Get-TreeRows {
    param([hashtable]$Snapshot, [int]$RootPid, [long]$RootTicks)
    $children = @{}
    foreach ($row in $Snapshot.Values) {
        $pp = [int]$row.ParentProcessId
        $cid = [int]$row.ProcessId
        if ($pp -le 0 -or $pp -eq $cid) { continue }
        if (-not $children.ContainsKey($pp)) {
            $children[$pp] = New-Object System.Collections.ArrayList
        }
        [void]$children[$pp].Add($row)
    }

    $rootReused = $false
    if ($RootTicks -gt 0 -and $Snapshot.ContainsKey($RootPid)) {
        $rootRow = $Snapshot[$RootPid]
        $currentRootTicks = [long]$rootRow.CreationTicks
        if ($currentRootTicks -gt 0 -and $currentRootTicks -ne $RootTicks) {
            $rootReused = $true
        }
    }
    $result = New-Object System.Collections.ArrayList
    $queue = New-Object System.Collections.Queue
    $seen = @{}
    # Start from RootPid even if the root row has already exited: Windows keeps
    # the original ParentProcessId on orphaned children, so they remain findable.
    # If RootPid was reused, do NOT seed it (that would traverse an unrelated
    # new tree); surviving original tracked nodes below are seeded instead.
    if (-not $rootReused) {
        $queue.Enqueue($RootPid)
        $seen[$RootPid] = $true
    }
    # Additional multi-source seeds: every still-live tracked process whose
    # creation time still matches. If an intermediate parent exited, or the
    # original root PID disappeared or was reused, root-only BFS could not
    # reach that node; seeding it lets us discover children it spawns after
    # reparenting and before the next verification snapshot.
    foreach ($key in @($script:Tracked.Keys)) {
        $trackedId = [int]$key
        if ($trackedId -le 1 -or $script:ProtectedPids.ContainsKey($trackedId)) { continue }
        if (-not $Snapshot.ContainsKey($trackedId)) { continue }
        $knownTicks = [long]$script:Tracked[$key]
        $currentTicks = [long]$Snapshot[$trackedId].CreationTicks
        if ($knownTicks -gt 0 -and $currentTicks -gt 0 -and $knownTicks -ne $currentTicks) { continue }
        if ($seen.ContainsKey($trackedId)) { continue }
        $seen[$trackedId] = $true
        $queue.Enqueue($trackedId)
    }

    while ($queue.Count -gt 0) {
        $parent = [int]$queue.Dequeue()
        if (-not $children.ContainsKey($parent)) { continue }
        foreach ($child in $children[$parent]) {
            $cid = [int]$child.ProcessId
            if ($seen.ContainsKey($cid)) { continue }
            $seen[$cid] = $true

            if ($cid -eq $PID -or $script:ProtectedPids.ContainsKey($cid)) { continue }
            if ($script:Tracked.ContainsKey($cid)) {
                $known = [long]$script:Tracked[$cid]
                $current = [long]$child.CreationTicks
                if ($known -gt 0 -and $current -gt 0 -and $known -ne $current) { continue }
            }

            [void]$result.Add($child)
            $queue.Enqueue($cid)
        }
    }
    return @($result.ToArray())
}

function Test-RootProcessAlive {
    if ($script:RootTicks -le 0) { return $false }
    try {
        $p = Get-Process -Id $MainPid -ErrorAction Stop
        $ticks = [long]0
        try {
            $ticks = $p.StartTime.ToUniversalTime().Ticks
        } catch {
            try {
                if ($p.HasExited) { return $false }
            } catch {
                return $false
            }
        }
        # Allow 1 second of rounding noise between CIM CreationDate and Process.StartTime.
        if ($ticks -gt 0 -and $script:RootTicks -gt 0 -and [Math]::Abs($ticks - $script:RootTicks) -gt 10000000) {
            return $false
        }
        return $true
    } catch {
        return $false
    }
}

function Get-AliveTrackedRows {
    param([hashtable]$Snapshot)
    $list = New-Object System.Collections.ArrayList
    foreach ($key in @($script:Tracked.Keys)) {
        $id = [int]$key
        if ($script:ProtectedPids.ContainsKey($id)) { continue }
        if (-not $Snapshot.ContainsKey($id)) { continue }
        $row = $Snapshot[$id]
        $known = [long]$script:Tracked[$key]
        $current = [long]$row.CreationTicks
        if ($known -gt 0 -and $current -gt 0 -and $known -ne $current) { continue }
        if ($known -eq 0 -and $current -gt 0) { $script:Tracked[$key] = $current }
        [void]$list.Add($row)
    }
    return @($list.ToArray())
}

function Get-TargetDepth {
    param($Row, [hashtable]$Snapshot)
    $pidValue = [int]$Row.ProcessId
    if ($pidValue -eq $MainPid) { return 0 }
    $depth = 1
    $cur = $Row
    $seen = @{}
    for ($i = 0; $i -lt 64; $i++) {
        $pp = [int]$cur.ParentProcessId
        if ($pp -eq $MainPid) { return $depth }
        if ($pp -le 1 -or $pp -eq [int]$cur.ProcessId -or $seen.ContainsKey($pp) -or -not $Snapshot.ContainsKey($pp)) {
            return $depth
        }
        $seen[$pp] = $true
        $cur = $Snapshot[$pp]
        $depth++
    }
    return $depth
}

function Invoke-TrackedCleanup {
    $maxRounds = [int]$script:CleanupRounds
    for ($round = 1; $round -le $maxRounds; $round++) {
        if ([DateTime]::UtcNow -ge $script:OverallDeadline) {
            throw 'overall timeout reached while terminating target processes'
        }

        $snap = Get-ProcessSnapshot
        $freshRows = @(Get-TreeRows -Snapshot $snap -RootPid $MainPid -RootTicks $script:RootTicks)
        foreach ($row in $freshRows) { Add-TrackedProcess -Row $row }

        $alive = @(Get-AliveTrackedRows -Snapshot $snap)
        if ($alive.Count -eq 0) {
            Write-Log ('cleanup round ' + $round + ': no tracked target processes remain')
            return
        }

        $withDepth = New-Object System.Collections.ArrayList
        foreach ($row in $alive) {
            [void]$withDepth.Add([pscustomobject]@{
                Row   = $row
                Depth = (Get-TargetDepth -Row $row -Snapshot $snap)
            })
        }
        $ordered = @($withDepth.ToArray() | Sort-Object -Property Depth -Descending)
        $summary = ($ordered | ForEach-Object {
            '{0}:{1}(d{2})' -f $_.Row.ProcessId, $_.Row.Name, $_.Depth
        }) -join ', '
        Write-Log ('cleanup round ' + $round + ': stopping targets deepest-first: ' + $summary)

        foreach ($entry in $ordered) {
            if ([DateTime]::UtcNow -ge $script:OverallDeadline) {
                Write-Log 'overall deadline reached during Stop-Process loop'
                break
            }
            $id = [int]$entry.Row.ProcessId
            if ($id -eq $PID -or $script:ProtectedPids.ContainsKey($id)) { continue }
            try {
                Stop-Process -Id $id -Force -ErrorAction Stop
                Write-Log ('Stop-Process -Force issued pid=' + $id + ' depth=' + $entry.Depth)
            } catch {
                $stillThere = $null
                try { $stillThere = Get-Process -Id $id -ErrorAction SilentlyContinue } catch { $stillThere = $null }
                if ($null -eq $stillThere) {
                    Write-Log ('pid=' + $id + ' exited before Stop-Process completed')
                } else {
                    Write-Log ('Stop-Process failed pid=' + $id + ': ' + $_.Exception.Message)
                }
            }
        }

        $verifyUntil = [DateTime]::UtcNow.AddMilliseconds(1200)
        if ($verifyUntil -gt $script:OverallDeadline) { $verifyUntil = $script:OverallDeadline }
        $remaining = @()
        do {
            Start-Sleep -Milliseconds 150
            $postSnap = Get-ProcessSnapshot
            # Expand and track fresh descendants before declaring zero; a
            # reparented tracked node may have spawned a new child just now.
            $postFresh = @(Get-TreeRows -Snapshot $postSnap -RootPid $MainPid -RootTicks $script:RootTicks)
            foreach ($row in $postFresh) { Add-TrackedProcess -Row $row }
            $remaining = @(Get-AliveTrackedRows -Snapshot $postSnap)
            if ($remaining.Count -eq 0) { break }
        } while ([DateTime]::UtcNow -lt $verifyUntil)

        if ($remaining.Count -eq 0) {
            Write-Log ('cleanup round ' + $round + ': verified zero tracked targets remain')
            return
        }
        $leftIds = ($remaining | ForEach-Object { $_.ProcessId }) -join ','
        Write-Log ('cleanup round ' + $round + ': still alive after verification: ' + $leftIds)
    }

    Start-Sleep -Milliseconds 200
    $finalSnap = Get-ProcessSnapshot
    $finalFresh = @(Get-TreeRows -Snapshot $finalSnap -RootPid $MainPid -RootTicks $script:RootTicks)
    foreach ($row in $finalFresh) { Add-TrackedProcess -Row $row }
    $left = @(Get-AliveTrackedRows -Snapshot $finalSnap)
    if ($left.Count -gt 0) {
        $detail = ($left | ForEach-Object { ($_.Name + '(' + $_.ProcessId + ')') }) -join ', '
        throw ('unable to terminate all target processes after ' + $maxRounds + ' rounds; remaining: ' + $detail)
    }
}

$script:InheritedEnvToClear = @(
    'ELECTRON_RUN_AS_NODE',
    'DSH_SUBPROCESS_RUNNER',
    'NODE_OPTIONS',
    'NODE_PATH',
    'ELECTRON_NO_ATTACH_CONSOLE',
    'ELECTRON_ENABLE_LOGGING',
    'ELECTRON_ENABLE_STACK_DUMPING',
    'ELECTRON_FORCE_IS_PACKAGED',
    'ELECTRON_OVERRIDE_DIST_PATH'
)

function Clear-InheritedLaunchEnvironment {
    foreach ($name in $script:InheritedEnvToClear) {
        $current = [Environment]::GetEnvironmentVariable($name, 'Process')
        if ($null -ne $current) {
            Write-Log ('clearing inherited process environment variable ' + $name)
            [Environment]::SetEnvironmentVariable($name, $null, 'Process')
            try { Remove-Item -Path ('Env:' + $name) -ErrorAction SilentlyContinue } catch { }
        }
    }
}

$exitCode = 0
try {
    # Status first, so the HTTP caller can observe helper progress.
    Write-Status 'running' 'starting' 'helper-started' $false
    Write-Log (
        'helper started mainPid={0} exe={1} gracefulWaitMs={2} launchWaitMs={3} cleanupRounds={4}' -f
        $MainPid, $ExePath, $script:GracefulWaitMs, $script:LaunchWaitMs, $script:CleanupRounds
    )

    # Give the in-app HTTP response / Task Scheduler launch a moment to settle.
    Start-Sleep -Milliseconds 600

    $initialSnapshot = Get-ProcessSnapshot
    $script:ProtectedPids = Get-HelperProtectedPids -Snapshot $initialSnapshot
    if ($script:ProtectedPids.ContainsKey($MainPid)) {
        throw ('refusing to target helper or one of its ancestors: pid=' + $MainPid)
    }

    $mainPresent = $initialSnapshot.ContainsKey($MainPid)
    if ($mainPresent) {
        $script:RootTicks = [long]$initialSnapshot[$MainPid].CreationTicks
        $initialTree = @(Get-TreeRows -Snapshot $initialSnapshot -RootPid $MainPid -RootTicks $script:RootTicks)
        foreach ($row in $initialTree) { Add-TrackedProcess -Row $row }
        Add-TrackedProcess -Row $initialSnapshot[$MainPid]
        Write-Log (
            'initial snapshot: main={0}({1}) trackedPids={2}' -f
            $MainPid, $initialSnapshot[$MainPid].Name, ((@($script:Tracked.Keys) | Sort-Object) -join ',')
        )
    } else {
        Write-Log ('initial snapshot: main pid=' + $MainPid + ' is not running; skipping graceful wait')
    }

    if ($mainPresent) {
        $script:Phase = 'graceful'
        $signalResult = Try-RequestSessionEnd -TargetPid $MainPid -PerWindowTimeoutMs 1000
        Write-Log ('WM_QUERYENDSESSION/WM_ENDSESSION target-only request: ' + $signalResult)
        Write-Status 'running' 'graceful' 'exit-requested' $false

        $graceDeadline = [DateTime]::UtcNow.AddMilliseconds($script:GracefulWaitMs)
        if ($graceDeadline -gt $script:OverallDeadline) { $graceDeadline = $script:OverallDeadline }
        while ([DateTime]::UtcNow -lt $graceDeadline) {
            if (-not (Test-RootProcessAlive)) { break }
            Start-Sleep -Milliseconds 200
        }
        $rootAlive = Test-RootProcessAlive
        Write-Log ('graceful wait finished: mainStillAlive=' + $rootAlive)
    } else {
        $script:Phase = 'graceful'
        Write-Status 'running' 'graceful' 'main-not-running' $false
    }

    $script:Phase = 'cleanup'
    $afterGraceSnapshot = Get-ProcessSnapshot
    if ($script:RootTicks -gt 0) {
        $freshAfterGrace = @(Get-TreeRows -Snapshot $afterGraceSnapshot -RootPid $MainPid -RootTicks $script:RootTicks)
        foreach ($row in $freshAfterGrace) { Add-TrackedProcess -Row $row }
    }
    $aliveAfterGrace = @(Get-AliveTrackedRows -Snapshot $afterGraceSnapshot)

    if ($aliveAfterGrace.Count -gt 0) {
        $script:Forced = $true
        $script:Phase = 'terminating'
        $reason = 'graceful-exit-left-descendants'
        if (Test-RootProcessAlive) { $reason = 'graceful-timeout-killing-tree' }
        Write-Status 'running' 'terminating' $reason $true
        Write-Log (
            'escalating to forced cleanup: reason={0} alive={1}' -f
            $reason, (($aliveAfterGrace | ForEach-Object { '{0}:{1}' -f $_.ProcessId, $_.Name }) -join ',')
        )
        Invoke-TrackedCleanup
    } else {
        Write-Log 'graceful exit verified: original main and all recorded descendants have ended'
    }

    # Final independent confirmation after the force loop (or after graceful exit).
    $finalTargetSnap = Get-ProcessSnapshot
    $finalTargetFresh = @(Get-TreeRows -Snapshot $finalTargetSnap -RootPid $MainPid -RootTicks $script:RootTicks)
    foreach ($row in $finalTargetFresh) { Add-TrackedProcess -Row $row }
    $remainingTargets = @(Get-AliveTrackedRows -Snapshot $finalTargetSnap)
    if ($remainingTargets.Count -gt 0) {
        $leftDetail = ($remainingTargets | ForEach-Object { ($_.Name + '(' + $_.ProcessId + ')') }) -join ', '
        throw ('target processes are still alive before relaunch: ' + $leftDetail)
    }

    $script:Phase = 'launching'
    Write-Status 'launching' 'launching' 'all-target-processes-ended' ([bool]$script:Forced)
    Write-Log ('all original targets ended; launching new instance (forced=' + $script:Forced + ')')

    $minimumRemainingMs = $script:LaunchWaitMs + 1500
    if ([DateTime]::UtcNow.AddMilliseconds($minimumRemainingMs) -ge $script:OverallDeadline) {
        throw 'overall timeout reached before relaunch; new instance was not started'
    }

    if ([string]::IsNullOrWhiteSpace($ExePath)) { throw 'ExePath is empty' }
    $exeFull = [IO.Path]::GetFullPath($ExePath)
    if (-not [IO.File]::Exists($exeFull)) { throw ('executable not found: ' + $exeFull) }
    $workDir = [IO.Path]::GetDirectoryName($exeFull)
    if ([string]::IsNullOrEmpty($workDir)) { throw ('cannot determine working directory for: ' + $exeFull) }

    Clear-InheritedLaunchEnvironment
    # Start detached so the old helper console can close without taking DSH down.
    # Electron consults this at startup and would otherwise re-attach to the helper's console.
    [Environment]::SetEnvironmentVariable('ELECTRON_NO_ATTACH_CONSOLE', '1', 'Process')
    Write-Log ('LaunchDetached exe=' + $exeFull + ' workDir=' + $workDir)
    Initialize-Native
    $newPidValue = [int][DshEasy2RestartNative]::LaunchDetached($exeFull, $workDir)
    if ($newPidValue -le 0) { throw 'detached launch did not return a valid process' }
    Write-Log ('new process started newPid=' + $newPidValue + '; verification waitMs=' + $script:LaunchWaitMs)

    Start-Sleep -Milliseconds $script:LaunchWaitMs
    $newAlive = $false
    try {
        $liveCheck = Get-Process -Id $newPidValue -ErrorAction Stop
        if ($null -ne $liveCheck -and -not $liveCheck.HasExited) { $newAlive = $true }
    } catch {
        $newAlive = $false
    }
    if (-not $newAlive) {
        throw ('new process exited before verification (newPid=' + $newPidValue + ', waitMs=' + $script:LaunchWaitMs + ')')
    }

    $script:Phase = 'complete'
    Write-Status 'success' 'complete' 'new-process-alive' ([bool]$script:Forced) -NewPid $newPidValue
    Write-Log ('success: newPid=' + $newPidValue + ' forced=' + $script:Forced)
    $exitCode = 0
} catch {
    $errorMessage = $_.Exception.Message
    if ([string]::IsNullOrWhiteSpace($errorMessage)) { $errorMessage = [string]$_ }
    $errorMessage = ($errorMessage -replace '[\r\n]+', ' ').Trim()

    Write-Log ('FAILED phase=' + $script:Phase + ' forced=' + $script:Forced + ': ' + $errorMessage)
    try {
        Write-Status 'failed' $script:Phase $errorMessage ([bool]$script:Forced)
    } catch {
        Write-Log ('failed to write failed status: ' + $_.Exception.Message)
    }

    if (-not $script:DialogShown) {
        $script:DialogShown = $true
        $dialogText = 'DeepSeek Harness could not be restarted.' + "`r`n`r`n" + $errorMessage +
            "`r`n`r`nHelper log: " + $LogPath
        Show-FailureDialog -Message $dialogText
    }
    $exitCode = 1
}

exit $exitCode
