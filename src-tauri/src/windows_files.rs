use crate::tools::{parse_detailed_tsv, parse_tar_verbose, run, ArchiveEntry, FileTools, ToolJob};
use std::{
    fs::File,
    io::BufReader,
    path::{Path, PathBuf},
    process::Command,
};
pub struct NativeFiles;

/// 只使用 Windows 系统目录自带的程序，避免误调用当前工作目录下的同名程序。
fn system_root() -> Result<PathBuf, String> {
    std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .ok_or_else(|| "无法定位 Windows 系统目录".into())
}

/// 为非 ZIP 格式加载系统归档工具，采用独立参数传递文件名。
fn tar() -> Result<Command, String> {
    let exe = system_root()?.join("System32").join("tar.exe");
    if !exe.is_file() {
        return Err("找不到系统 tar.exe，请检查 Windows 系统组件".into());
    }
    Ok(Command::new(exe))
}
/// 按扩展名识别 ZIP，其他归档保留系统 tar 的格式支持。
fn is_zip(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"))
}

/// 使用系统 .NET ZIP 接口处理中文目录和条目，返回与公共归档处理一致的临时输出文件。
/// 仅运行固定脚本，源路径和可选目标路径经 Windows 宽字符环境传入，避免代码页替换和命令插值。
fn zip_command(
    source: &Path,
    dest: Option<&Path>,
    script: &'static str,
    seconds: u64,
    job: &ToolJob,
) -> Result<File, String> {
    let mut cmd =
        Command::new(system_root()?.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"));
    cmd.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"])
        .arg(format!("$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression; Add-Type -AssemblyName System.IO.Compression.FileSystem; {script}"))
        .env("CLIPNEST_ARCHIVE_SOURCE", source);
    if let Some(dest) = dest {
        cmd.env("CLIPNEST_ARCHIVE_DEST", dest);
    }
    run(&mut cmd, seconds, job)
}

impl FileTools for NativeFiles {
    /// 以无 BOM 的 UTF-8 输出 ZIP 清单，统一目录分隔符供公共模块逐行读取。
    fn list(path: &Path, job: &ToolJob) -> Result<File, String> {
        if !is_zip(path) {
            return run(tar()?.arg("-tf").arg(path), 60, job);
        }
        zip_command(
            path,
            None,
            r"
            $zip = [IO.Compression.ZipFile]::OpenRead($env:CLIPNEST_ARCHIVE_SOURCE)
            try {
                $writer = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), [Text.UTF8Encoding]::new($false))
                try {
                    foreach ($entry in $zip.Entries) { $writer.WriteLine($entry.FullName.Replace('\','/')) }
                } finally { $writer.Dispose() }
            } finally { $zip.Dispose() }
        ",
            60,
            job,
        )
    }

    /// 输出详细清单供公共预检：非 ZIP 用 tar 详细清单；
    /// ZIP 用 .NET 接口逐条目输出类型、大小、压缩后大小与符号链接目标（TSV，转义见公共解析）。
    fn list_detailed(path: &Path, job: &ToolJob) -> Result<Vec<ArchiveEntry>, String> {
        if !is_zip(path) {
            let output = run(tar()?.arg("-tvf").arg(path), 60, job)?;
            return parse_tar_verbose(BufReader::new(output));
        }
        let output = zip_command(
            path,
            None,
            r#"
            $zip = [IO.Compression.ZipFile]::OpenRead($env:CLIPNEST_ARCHIVE_SOURCE)
            try {
                $writer = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), [Text.UTF8Encoding]::new($false))
                try {
                    foreach ($entry in $zip.Entries) {
                        $name = $entry.FullName.Replace('\','/')
                        $mode = ($entry.ExternalAttributes -shr 16) -band 0xFFFF
                        $type = $mode -band 0xF000
                        $kind = 'f'
                        $target = ''
                        if ($name.EndsWith('/') -or $type -eq 0x4000) { $kind = 'd' } elseif ($type -eq 0xA000) {
                            $kind = 'l'
                            if ($entry.Length -le 65536) {
                                $stream = $entry.Open()
                                try {
                                    $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::UTF8)
                                    try { $target = $reader.ReadToEnd() } finally { $reader.Dispose() }
                                } finally { $stream.Dispose() }
                            }
                        } elseif ($type -ne 0 -and $type -ne 0x8000) { $kind = 'x' }
                        $escName = $name.Replace('\','\\').Replace("`t",'\t').Replace("`r",'\r').Replace("`n",'\n')
                        $escTarget = $target.Replace('\','\\').Replace("`t",'\t').Replace("`r",'\r').Replace("`n",'\n')
                        $writer.WriteLine($kind + "`t" + $entry.Length + "`t" + $entry.CompressedLength + "`t" + $escName + "`t" + $escTarget)
                    }
                } finally { $writer.Dispose() }
            } finally { $zip.Dispose() }
        "#,
            60,
            job,
        )?;
        parse_detailed_tsv(BufReader::new(output))
    }

    /// 将 ZIP 解压到用户指定的目录，交由系统 ZIP 接口检查条目边界。调用前已通过预检。
    fn extract(path: &Path, dest: &Path, job: &ToolJob) -> Result<(), String> {
        if !is_zip(path) {
            return run(tar()?.arg("-xf").arg(path).arg("-C").arg(dest), 1800, job).map(drop);
        }
        zip_command(path, Some(dest),
            "[IO.Compression.ZipFile]::ExtractToDirectory($env:CLIPNEST_ARCHIVE_SOURCE, $env:CLIPNEST_ARCHIVE_DEST)",
            1800, job).map(drop)
    }

    /// 使用 UTF-8 写入 ZIP 条目，保留最外层文件夹及公共模块生成的避重名称。
    fn zip(path: &Path, dest: &Path, job: &ToolJob) -> Result<(), String> {
        if path.file_name().is_none() {
            return Err("无法压缩磁盘根目录".into());
        }
        zip_command(path, Some(dest),
            "[IO.Compression.ZipFile]::CreateFromDirectory($env:CLIPNEST_ARCHIVE_SOURCE, $env:CLIPNEST_ARCHIVE_DEST, [IO.Compression.CompressionLevel]::Optimal, $true, [Text.Encoding]::UTF8)",
            1800, job).map(drop)
    }
    /// 用资源管理器定位输出路径，命令不经过脚本解释器。
    fn reveal(path: &Path) -> Result<(), String> {
        Command::new(system_root()?.join("explorer.exe"))
            .arg("/select,")
            .arg(path)
            .spawn()
            .map_err(|_| "无法打开资源管理器")?;
        Ok(())
    }
}
