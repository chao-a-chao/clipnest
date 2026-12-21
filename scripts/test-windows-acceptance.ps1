# 仅使用虚构的进程、测试目录与无效的占位包，验证验收脚本本身。不会执行安装程序。
$ErrorActionPreference = 'Stop'
$measure = Join-Path $PSScriptRoot 'measure-windows.ps1'
$prepare = Join-Path $PSScriptRoot 'windows-acceptance.ps1'

# 模拟常驻进程，确保本测试不依赖 Windows 桌面。
function Get-Process {
    param($Id)
    [pscustomobject]@{ProcessName='clipnest'}
}

# 模拟两帧测试进程树及其他应用的网页。第二帧故意让面板退出并保留网页，防止漏计。
function Get-CimInstance {
    param($ClassName,$Filter,$Property)
    $created = [datetime]'2026-01-01'
    if ($Property -contains 'CommandLine') {
        if ($Filter -notmatch 'ProcessId\s*=\s*(\d+)') { throw '不能读取全机命令行' }
        $kind = switch ([int]$Matches[1]) {
            7003 { '' }
            7004 { '--type=renderer' }
            7005 { '--type=gpu-process' }
            7006 { '--type=utility --utility-sub-type=network.mojom.NetworkService' }
            default { throw '不应查询无关进程' }
        }
        return [pscustomobject]@{ CreationDate=$created; CommandLine="test-only-command $kind" }
    }
    $state.Frame++
    if ($state.Frame -gt 2) { return }
    foreach ($item in @(@(9009,2,'msedgewebview2.exe'),@(7004,7003,'msedgewebview2.exe'),
        @(7003,7002,'msedgewebview2.exe'),@(7001,1,'clipnest.exe'),@(7002,7001,'clipnest.exe'),
        @(7005,7003,'msedgewebview2.exe'),@(7006,7003,'msedgewebview2.exe'),@(7007,7002,'tar.exe'))) {
        if ($state.Frame -eq 2 -and $item[0] -in 7002,7007) { continue }
        [pscustomobject]@{ProcessId=$item[0];ParentProcessId=$item[1];Name=$item[2];WorkingSetSize=2MB
            KernelModeTime=0;UserModeTime=$state.Frame * 1000000;CreationDate=$created}
    }
}

# 验证错误输入必须被拒绝，避免把脚本路径错误当成预期失败。
function Assert-Rejected {
    param([scriptblock]$Action,[string]$Message)
    try { & $Action | Out-Null }
    catch {
        if ($_.Exception.Message -notmatch $Message) { throw }
        return
    }
    throw "错误输入没有被拒绝 $Message"
}

$state = @{Frame=0}
$rows = @(& $measure -RootId 7001 -Seconds 10 -Interval 1)
$roles = 'host','panel','archive','browser','renderer','gpu','network'
if ($rows.Count -ne 12 -or ($rows.ProcessId -contains 9009) -or
    (Compare-Object $roles ($rows.Role | Sort-Object -Unique)) -or
    ($rows | ConvertTo-Json) -match 'test-only-command' -or
    $rows[-1].CpuPercentOneCore -le 0 -or $rows[0].WorkingSetMiB -ne 2 -or !$rows[0].Utc) {
    throw '虚构进程归属、角色、时刻或采样指标异常'
}
Write-Output 'PASS 进程角色、关闭后残留、隐私边界及工作集与 CPU'
$metadata = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '../version.json') | ConvertFrom-Json
$pkg = Join-Path ([IO.Path]::GetTempPath()) ("clipnest-package-" + [guid]::NewGuid())
$null = New-Item -ItemType Directory -Path $pkg
$fixture = $null
try {
    $name = $metadata.assets.windows
    $file = Join-Path $pkg $name
    $sums = Join-Path $pkg 'SHA256SUMS.txt'
    Set-Content -LiteralPath $file -Value 'only a hash fixture'
    $hash = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash
    Set-Content -LiteralPath $sums -Value "$hash  ./other.exe"
    Assert-Rejected { & $prepare -PackageDirectory $pkg } 'SHA256SUMS'
    Set-Content -LiteralPath $sums -Value @("$hash  ./$name","$hash  $name")
    Assert-Rejected { & $prepare -PackageDirectory $pkg } 'SHA256SUMS'
    Set-Content -LiteralPath $sums -Value "$hash  ./$name"
    $fixture = & $prepare -PackageDirectory $pkg
    if ($fixture.Sha256 -ne $hash -or (Get-Content -LiteralPath (Join-Path $fixture.Directory 'texts.txt')).Count -ne 105) {
        throw '虚构素材数量或实际校验和不匹配'
    }
    Move-Item -LiteralPath $sums -Destination (Join-Path $pkg 'SHA256SUMS-windows.txt')
    Add-Content -LiteralPath $file -Value 'changed'
    Assert-Rejected { & $prepare -PackageDirectory $pkg } 'SHA-256'
    $dest = Join-Path $pkg 'unpacked'
    [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $fixture.Directory 'reference.zip'),$dest)
    & $prepare -Fixture $fixture.Directory -Extracted $dest
    Set-Content -LiteralPath (Join-Path $dest 'extra.txt') -Value 'extra file'
    Assert-Rejected { & $prepare -Fixture $fixture.Directory -Extracted $dest } '不一致'
    Remove-Item -LiteralPath (Join-Path $dest 'extra.txt')
    Set-Content -LiteralPath (Join-Path $dest 'one.txt') -Value 'changed'
    Assert-Rejected { & $prepare -Fixture $fixture.Directory -Extracted $dest } '不一致'
    Write-Output 'PASS 清单缺项与重复、包变更、素材生成和解压比对'
} finally {
    Remove-Item -LiteralPath $pkg -Recurse -Force
    if ($fixture -and (Split-Path $fixture.Directory -Leaf) -like 'ClipNest-fixture-*') {
        Remove-Item -LiteralPath $fixture.Directory -Recurse -Force
    }
}
