# 仅在 GitHub 临时 Windows 托管机上验证安装包，不启动应用，不读取系统剪贴板。
$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows') {
    throw '仅允许在临时 Windows 托管机上执行安装验证'
}
$metadata = Get-Content -Raw -LiteralPath 'version.json' | ConvertFrom-Json
$setup = (Resolve-Path -LiteralPath (Join-Path 'release' $metadata.assets.windows)).Path
$install = Join-Path $env:RUNNER_TEMP ("ClipNest-test-" + [guid]::NewGuid())
$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\ClipNest'
if ((Test-Path $uninstallKey) -or (Test-Path "$env:LOCALAPPDATA\ClipNest") -or (Test-Path $install)) {
    throw '检测到已存在的安装路径，停止验证'
}
$process = Start-Process -FilePath $setup -ArgumentList '/S',"/D=$install" -Wait -PassThru
if ($process.ExitCode -ne 0) { throw "安装失败 $($process.ExitCode)" }
$exe = Join-Path $install 'clipnest.exe'
$uninstaller = Join-Path $install 'uninstall.exe'
if (!(Test-Path $exe) -or !(Test-Path $uninstaller) -or !(Test-Path $uninstallKey)) {
    throw '未找到应用、卸载程序或当前用户的卸载项'
}
$built = 'src-tauri/target/x86_64-pc-windows-msvc/release/clipnest.exe'
node scripts/verify-windows-binary.mjs $built $exe
if ($LASTEXITCODE -ne 0) { throw '安装后的程序与打包输入不同' }
$process = Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait -PassThru
if ($process.ExitCode -ne 0 -or (Test-Path $exe) -or (Test-Path $uninstallKey)) {
    throw '卸载验证失败'
}
Write-Output '安装和卸载结构校验通过，桌面交互另行实测'
