# ClipNest · Windows x64 桌面验收

每个候选的结论与安装包 SHA-256 绑定。交叉构建的 GNU LLVM 包和 Windows CI 的 MSVC 包要单独记录。更换安装包后，不能套用另一包的桌面结果。

## 环境与证据

仅在获准使用的独立 Windows x64 测试账户中操作。需要 PowerShell 7、WebView2 和系统自带的 `%SystemRoot%\System32\tar.exe`。确认测试桌面没有现有 ClipNest、实际用户数据、剪贴板同步、远程剪贴板重定向或共享文件夹。任一条件不满足就记录阻塞，保留现状。不要在日常账户运行。遇到签名、管理员权限或系统策略拦截时记录并停止，不关闭保护。候选当前未签名。

| 检查层 | 实际覆盖 | 需要人工补充 |
| --- | --- | --- |
| 本地 PowerShell 脚本 | 安装包文件名及哈希、创建虚构素材、比对解压文件、记录进程采样 | 确认清单来源、安装包来源和测试账户隔离 |
| Windows CI | MSVC 构建和单元测试、临时机静默安装、核对程序与卸载项、静默卸载 | 不启动应用，无法验证 GUI、托盘、全局快捷键和 WebView2 生命周期 |
| Windows 实机 | 下表各项及长测 | 记录真实操作时刻、异常、重试及未覆盖项，验收前不发版 |

包、清单和工程须对应同一版本。从工程根目录运行，若使用其他候选目录则替换参数。解压 Windows CI 产物时将安装包与 `SHA256SUMS-windows.txt` 放在同一空目录。双平台候选使用 `SHA256SUMS.txt`。清单应与交付方另存的哈希交叉核对。脚本不启动安装程序、不读写剪贴板、不改注册表。

```powershell
$case = & ./scripts/windows-acceptance.ps1 -PackageDirectory ./release/toolbox
$case | Format-List
$base = $case.Directory
$uninstall = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\ClipNest'
$run = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
if ((Get-Process -Name clipnest -ErrorAction SilentlyContinue) -or
    (Test-Path $uninstall) -or (Test-Path "$env:LOCALAPPDATA\ClipNest") -or
    (Test-Path "$env:APPDATA\app.clipnest.windows") -or
    (Test-Path "$env:LOCALAPPDATA\app.clipnest.windows") -or
    (Get-ItemProperty -LiteralPath $run -Name ClipNest -ErrorAction SilentlyContinue)) {
    throw '已有安装或数据，停止当前测试'
}
```

`$base` 是本次新建的独立临时目录。将采样 CSV 和观察记录保存在该目录下，避免放进压缩源目录。只使用生成的文本、文件和自绘图形。不要使用真实账户、密码或剪贴板内容，不点击联网更新或外部链接。

## 实机操作表

| 编号 | 操作 | 预期与记录 |
| --- | --- | --- |
| 01 | 打开 `$case.Installer`，选择当前用户安装到空目录。启动前在测试账户记事本中复制一行虚构文字。首次手动启动，再启动一次 | 有当前用户卸载项、单个托盘和单个常驻实例。显示工具入口，历史为空，没有保险箱或填充入口。记录安装路径、版本及 WebView2 版本 |
| 02 | 点窗口关闭按钮。等待空闲后用任务管理器确认常驻 PID，启动下方采样。左击托盘开关面板，右击选择打开 | 关闭后托盘存活。无文件任务时面板和该实例网页进程退出，重开只出现一个面板 |
| 03 | 切到记事本按 Ctrl+Alt+Space，搜索“文件”“CPU”，用上下键和 Enter 选择；试 Ctrl+1、2、3、Ctrl+F、Esc、Ctrl+K、Ctrl+逗号 | 可唤出工具入口、选择三项工具、搜索历史、回到入口和进入设置。显示 Windows 键名，输入法组合不误触 |
| 04 | 设置中录入 Ctrl+Alt+Shift+K，取消另一组录入，退出重开并试新旧组合。再做下文冲突试验 | 新组合持久化、旧组合不再唤出。冲突有提示或系统拦截记录，失败后仍可从托盘恢复 |
| 05 | 在测试记事本中打开 `texts.txt`，逐行单独复制 001 到 105。先固定 001，再继续。间隔至少 0.5 秒，部分复制在关窗后完成 | 仅有 100 条，保留 001 和 007–105，最近在前。搜索、分类和固定正确。退出再开仍有 100 条。一次复制多行只算一次 |
| 06 | 复制虚构多行中文、`https://example.invalid/clipnest`、画图中自绘的图形、资源管理器中的样例文件。逐类点历史复制并粘贴到测试目的地，文件仅粘到空测试目录。删除一条，取消清空，再清空未固定项，最后从设置清空全部 | 内容与类型一致，回写不产生重复历史，清空未固定项保留 001，设置二次确认后才清空固定项。仅记录编号与数量 |
| 07 | 预览 `reference.zip`，解压到新的空目录。选择 `$case.Source` 压缩两次，再解压其中一个 ZIP。分别执行下方文件比对 | 识别中文、空格和嵌套路径。同名自动改名，首次输出未被覆盖。两次比对均通过。能在资源管理器中定位输出 |
| 08 | 打开 `broken.zip`，取消一次选择。用单独目录中多份虚构二进制素材制造耗时压缩。进行时切换工具、收起、再打开 | 损坏包明确报错，取消不误报成功。面板可响应，收起后任务继续，结束后释放闲置面板。记录压缩时长和结果，没能覆盖在途任务则标为未测 |
| 09 | 打开监控页，观察 CPU 预热，等待至少 1 分钟。与任务管理器和系统盘属性对照，切换工具、最小化再恢复 | 约每 2 秒刷新，CPU 在 0–100% 间，内存和系统盘已用量不超过总量。暂停后曲线不补写历史。记录时刻与资源变化，采样本身不能证明每次内部调用都已停止 |
| 10 | 按下文时序长测。最后托盘选择退出，检查本次进程树、快捷键和托盘 | 退出后无自有残留进程，热键释放，其他应用不受影响。退出测试需要独立记录，不用强制结束替代 |
| 11 | 从系统“已安装的应用”选择本次 ClipNest 卸载，核对安装路径、当前用户卸载项和本应用登录值 | 安装目录内应用、卸载器及该卸载项已移除，没有遗留本次自启命令。单独记录测试历史目录是否保留，不能把程序卸载当作历史擦除。勿删除未知目录或更改其他应用 |

### 可复现的快捷键冲突

先完成正常注册试验并保存 Ctrl+Alt+Shift+K，然后从托盘退出。在同一隔离测试桌面另开 PowerShell 7 窗口临时占用同一组合。该命令不持久化设置，测试完成后自动注销。若不能临时注册或不允许执行，标记未测。

```powershell
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class ClipNestHotKeyFixture {
    // 在测试线程短时占用指定组合键，不监听普通按键。
    [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr h, int id, uint mods, uint key);
    // 在同一线程释放本次占用，不修改其他热键。
    [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr h, int id);
    // 最多占用 90 秒，注册失败则立即停止。
    public static void Hold() {
        if (!RegisterHotKey(IntPtr.Zero, 101, 7, 0x4B)) throw new Exception("组合已占用");
        try { Console.WriteLine("已占用 Ctrl+Alt+Shift+K"); System.Threading.Thread.Sleep(90000); }
        finally { UnregisterHotKey(IntPtr.Zero, 101); }
    }
}
'@
[ClipNestHotKeyFixture]::Hold()
```

占用期间启动 ClipNest，检查设置是否提示冲突，再改为未占用的 Ctrl+Alt+Shift+J。尝试重新录入 K。若系统先截获了组合而未送至界面，记录未覆盖的“运行中注册失败”分支，不算通过。验证 J 仍可用。占用结束后可重新录入 K。登录项变更仅在该测试账户另有授权时验证，否则保持原状并记录未测。

### 文件内容核对

`-Extracted` 指向实际含有 `one.txt` 的那一级。应用打包时保留顶层文件夹。对每次解压分别运行以下命令。检查相对路径、文件数量和字节哈希，不比较修改时间。

```powershell
& ./scripts/windows-acceptance.ps1 -Fixture $base -Extracted (Join-Path $base 'reference')
& ./scripts/windows-acceptance.ps1 -Fixture $base -Extracted (Join-Path $base '样例 文件 2/样例 文件')
```

### 资源采样与退出

启动后先收起并等待文件任务结束，确认只剩常驻端。在同一测试账户的独立 PowerShell 窗口运行。示例最长 100 分钟，若需更长观察则调整参数。每轮用新的 CSV 文件名，避免覆盖已有证据。

```powershell
$base = Read-Host '输入本次临时目录的路径'
$hosts = @(Get-Process -Name clipnest)
if ($hosts.Count -ne 1) { throw '需先确认只有当前测试常驻端' }
$csv = Join-Path $base ("resources-" + [guid]::NewGuid() + ".csv")
& ./scripts/measure-windows.ps1 -RootId $hosts[0].Id -Seconds 6000 -Interval 2 |
    Export-Csv -LiteralPath $csv -NoTypeInformation -Encoding utf8 -NoClobber
```

用 UTC 记录阶段起止时间、开窗是否真实可见、遮挡或休眠区间。建议依次进行后台空闲 5 分钟、后台复制 5 分钟、连续显示剪贴板 60 分钟（每 10 分钟前 8 分钟复制同一组虚构素材、后 2 分钟停写）、监控页 5 分钟、20 轮开关（开关各停约 6 秒）、关闭后空闲 5 分钟、托盘退出。不要用空窗、跳过的负载或休眠凑时长。功能试验中如退出并重启，须对新的常驻 PID 另起采样。

- 以 `Utc` 和 `Seconds` 对齐阶段，按 `Role` 和 `ProcessId` 分开统计。记录 host、panel、browser、renderer、gpu、network、其他 webview2 和 archive 的起点、峰值、停写末值和退出时刻。缺少可识别角色要标明不可观测，不写成零。
- `WorkingSetMiB` 是工作集，含共享页。不能将多个工作集相加当作独占内存。CPU 按单核计，首个样本无区间值，跨 PID 不能直接相减。启动与退出之间的短进程可能漏采，必要时用任务管理器交叉核对。
- 比较多轮同负载下的停写末值和峰值，核实关窗后是否释放。持续抬升或无响应时保留原始 CSV 和最短复现步骤，不能只报最低值。采样脚本在进程树消失或到达时限后结束，要再次检查残留。

## 填写验收记录

| 字段 | 结果 |
| --- | --- |
| 候选文件、SHA-256、构建目标、来源提交或工作区指纹 | 待填 |
| Windows 版本、处理器、内存、WebView2、系统 tar | 待填 |
| 01–11 各项结果及未覆盖分支 | 待测 |
| 分段 UTC 时间、持续时长、复制数量、开关次数、休眠与遮挡 | 待测 |
| 分进程工作集、CPU、退出残留及 CSV 位置 | 待测 |
| 故障、重试、阻塞及验收结论 | 待测 |

只归档脱敏的本地记录，临时目录按测试账户策略处理。任何未测项均保留实际状态，不能依据 CI 或其他平台通过推定 Windows 桌面通过。
