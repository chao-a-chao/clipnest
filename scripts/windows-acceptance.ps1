# 使用 PowerShell 7。仅校验本地候选和准备虚构素材，或核对应用解压后的目录。
# 不运行安装程序、不触碰剪贴板和注册表。参数示例见 docs/windows-gui-acceptance.md。
[CmdletBinding()]
param(
    [Parameter(Mandatory,ParameterSetName='Prepare')][string]$PackageDirectory,
    [Parameter(Mandatory,ParameterSetName='Compare')][string]$Fixture,
    [Parameter(Mandatory,ParameterSetName='Compare')][string]$Extracted
)
$ErrorActionPreference = 'Stop'

# 遍历指定的测试目录，生成相对文件名和 SHA-256 清单，忽略 ZIP 的时间戳差异。
function Get-FileManifest {
    param([string]$Directory)
    $base = (Get-Item -LiteralPath $Directory).FullName
    Get-ChildItem -LiteralPath $base -Recurse -File -Force | ForEach-Object {
        $name = [IO.Path]::GetRelativePath($base,$_.FullName).Replace('\','/')
        $hash = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash
        "$hash  $name"
    } | Sort-Object
}

if ($PSCmdlet.ParameterSetName -eq 'Compare') {
    $expected = @(Get-Content -LiteralPath (Join-Path $Fixture 'source.sha256'))
    $actual = @(Get-FileManifest $Extracted)
    if (!$expected.Count -or (Compare-Object $expected $actual -CaseSensitive)) {
        throw '解压文件的相对路径、数量或 SHA-256 不一致'
    }
    Write-Output "PASS 解压结果与虚构源文件一致，共 $($actual.Count) 个文件"
    return
}

# 安装文件名由版本确定，只认清单中完整且唯一的一行，兼容两种相对路径和二进制标记。
$metadata = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '../version.json') | ConvertFrom-Json
$name = "ClipNest-$($metadata.version)-windows-x64-setup.exe"
if ($metadata.assets.windows -cne $name) { throw '版本与安装包名称不一致' }
$installer = Get-Item -LiteralPath (Join-Path $PackageDirectory $name)
$pattern = '^([a-fA-F0-9]{64}) [ *](?:\./)?' + [regex]::Escape($name) + '$'
$manifest = Join-Path $PackageDirectory 'SHA256SUMS.txt'
# 日常 CI 提供分平台清单。统一清单存在却校验失败时，不能退回另一份清单绕过检查。
if (!(Test-Path -LiteralPath $manifest)) { $manifest = Join-Path $PackageDirectory 'SHA256SUMS-windows.txt' }
$entries = @(Get-Content -LiteralPath $manifest | Where-Object { $_ -cmatch $pattern })
if ($entries.Count -ne 1) { throw 'SHA256SUMS 清单必须且只能有一条对应的 Windows 记录' }
$sha = (Get-FileHash -LiteralPath $installer.FullName -Algorithm SHA256).Hash
if ($installer.Length -eq 0 -or $sha -ne $entries[0].Substring(0,64)) { throw '候选包为空或 SHA-256 不符，停止验收' }

$dir = Join-Path ([IO.Path]::GetTempPath()) ("ClipNest-fixture-" + [guid]::NewGuid())
$null = New-Item -ItemType Directory -Path $dir
$source = Join-Path $dir '样例 文件'
$nested = Join-Path $source '第二层'
$null = New-Item -ItemType Directory -Path $nested
1..105 | ForEach-Object { 'ClipNest-test-{0:D3}' -f $_ } | Set-Content -LiteralPath (Join-Path $dir 'texts.txt') -Encoding utf8
Set-Content -LiteralPath (Join-Path $source 'one.txt') -Value 'ClipNest 纯虚构样例' -Encoding utf8
[IO.File]::WriteAllBytes((Join-Path $nested 'file 2.bin'),[byte[]](0..255))
[IO.File]::WriteAllBytes((Join-Path $nested 'empty.txt'),[byte[]]@())
Get-FileManifest $source | Set-Content -LiteralPath (Join-Path $dir 'source.sha256') -Encoding utf8
[IO.Compression.ZipFile]::CreateFromDirectory($source,(Join-Path $dir 'reference.zip'))
Set-Content -LiteralPath (Join-Path $dir 'broken.zip') -Value 'ClipNest invalid archive'
[pscustomobject]@{ Installer=$installer.FullName; Sha256=$sha; Directory=$dir; Source=$source }
