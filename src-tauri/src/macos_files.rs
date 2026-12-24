// 只有平台层了解系统命令及其参数，Windows 可在同一接口下换用本机归档实现。
use crate::tools::{parse_tar_verbose, run, ArchiveEntry, FileTools, ToolJob};
use std::{fs::File, io::BufReader, path::Path, process::Command};

pub struct NativeFiles;

impl FileTools for NativeFiles {
    /// 让系统归档工具枚举源文件，将逐行清单交给公共预览逻辑。
    fn list(path: &Path, job: &ToolJob) -> Result<File, String> {
        run(Command::new("/usr/bin/tar").arg("-tf").arg(path), 60, job)
    }

    /// 用详细清单（类型、大小、链接目标）供公共预检在解压前校验每个条目。
    fn list_detailed(path: &Path, job: &ToolJob) -> Result<Vec<ArchiveEntry>, String> {
        let output = run(Command::new("/usr/bin/tar").arg("-tvf").arg(path), 60, job)?;
        parse_tar_verbose(BufReader::new(output))
    }

    /// 解压到用户指定的目录，沿用原有半小时超时与错误信息。调用前已通过预检。
    fn extract(path: &Path, dest: &Path, job: &ToolJob) -> Result<(), String> {
        run(
            Command::new("/usr/bin/tar")
                .arg("-xf")
                .arg(path)
                .arg("-C")
                .arg(dest),
            1800,
            job,
        )
        .map(drop)
    }

    /// 把目录及其本身写入 ZIP，跳过 macOS 专有的扩展属性和资源分支。
    fn zip(path: &Path, dest: &Path, job: &ToolJob) -> Result<(), String> {
        run(
            Command::new("/usr/bin/ditto")
                .args([
                    "-c",
                    "-k",
                    "--keepParent",
                    "--norsrc",
                    "--noextattr",
                    "--noacl",
                ])
                .arg(path)
                .arg(dest),
            1800,
            job,
        )
        .map(drop)
    }

    /// 在访达中选中处理结果，等待系统命令退出以回收子进程。
    fn reveal(path: &Path) -> Result<(), String> {
        Command::new("/usr/bin/open")
            .arg("-R")
            .arg(path)
            .status()
            .map_err(|_| "无法在访达中显示")?;
        Ok(())
    }
}
