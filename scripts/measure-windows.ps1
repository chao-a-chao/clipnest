# 指定测试用常驻进程 ID，返回自身、面板及网页子进程的分时采样。仅输出数字和进程角色。
# 在独立 Windows 测试账户内运行，切换工具时记录时间，使用虚构内容。
param(
    [Parameter(Mandatory)][ValidateRange(1,2147483647)][int]$RootId,
    [ValidateRange(1,86400)][int]$Seconds = 900,
    [ValidateRange(1,60)][int]$Interval = 5
)
$ErrorActionPreference = 'Stop'

# 仅在已确认归属的 WebView2 进程首次出现时读取其类型，返回角色，不保留实际命令行。
function Get-WebViewRole {
    param($Row)
    try {
        $filterById = "ProcessId=$([int]$Row.ProcessId) AND Name='msedgewebview2.exe'"
        $info = Get-CimInstance -ClassName Win32_Process -Filter $filterById -Property CommandLine,CreationDate
        if (!$info.CommandLine -or $info.CreationDate.Ticks -ne $Row.CreationDate.Ticks) { return 'webview2' }
        $cmd = $info.CommandLine
        if ($cmd -match '--type=renderer\b') { return 'renderer' }
        if ($cmd -match '--type=gpu-process\b') { return 'gpu' }
        if ($cmd -match '--utility-sub-type=network\.mojom\.NetworkService\b') { return 'network' }
        if ($cmd -notmatch '--type=') { return 'browser' }
    } catch {
        # 查询期间退出或权限受限时保留工作集采样，不猜测子类型。
        return 'webview2'
    }
    return 'webview2'
}

if ((Get-Process -Id $RootId).ProcessName -ne 'clipnest') { throw '需要指定 ClipNest 常驻端的进程 ID' }
$clock = [Diagnostics.Stopwatch]::StartNew()
$previous = @{}
$filter = "Name='clipnest.exe' OR Name='msedgewebview2.exe' OR Name='tar.exe'"
$fields = 'Name','ProcessId','ParentProcessId','CreationDate','WorkingSetSize','KernelModeTime','UserModeTime'
while ($clock.Elapsed.TotalSeconds -lt $Seconds) {
    $rows = @(Get-CimInstance -ClassName Win32_Process -Filter $filter -Property $fields)
    $now = $clock.Elapsed.TotalSeconds
    $utc = [datetime]::UtcNow.ToString('o')
    $tree = @{}
    # 以 ID 和创建时间识别实例。保留刚刚失去父进程的已知子进程，便于检查关闭后是否残留。
    foreach ($row in $rows) {
        $id = [int]$row.ProcessId
        $key = "$id-$($row.CreationDate.Ticks)"
        if ($previous.ContainsKey($key) -or ($previous.Count -eq 0 -and $id -eq $RootId)) { $tree[$id] = $true }
    }
    do {
        $count = $tree.Count
        foreach ($row in $rows) {
            if ($tree.ContainsKey([int]$row.ParentProcessId)) { $tree[[int]$row.ProcessId] = $true }
        }
    } while ($tree.Count -gt $count)
    if (!$tree.Count) { break }
    $next = @{}
    foreach ($row in $rows) {
        $id = [int]$row.ProcessId
        if (!$tree.ContainsKey($id)) { continue }
        $key = "$id-$($row.CreationDate.Ticks)"
        $total = ([double]$row.KernelModeTime + [double]$row.UserModeTime) / 10000000
        $usage = $null
        if ($previous.ContainsKey($key)) {
            $last = $previous[$key]
            $usage = [Math]::Round(100 * ($total - $last.Total) / ($now - $last.Time), 3)
        }
        $role = if ($previous.ContainsKey($key)) { $previous[$key].Role }
                elseif ($id -eq $RootId) { 'host' } elseif ($row.Name -eq 'clipnest.exe') { 'panel' }
                elseif ($row.Name -eq 'tar.exe') { 'archive' } else { Get-WebViewRole $row }
        $next[$key] = @{ Time = $now; Total = $total; Role = $role }
        [pscustomobject]@{
            Utc = $utc
            Seconds = [Math]::Round($now, 2)
            Role = $role
            ProcessId = $id
            ParentId = $row.ParentProcessId
            WorkingSetMiB = [Math]::Round($row.WorkingSetSize / 1MB, 3)
            CpuSeconds = [Math]::Round($total, 4)
            CpuPercentOneCore = $usage
        }
    }
    $previous = $next
    Start-Sleep -Seconds $Interval
}
