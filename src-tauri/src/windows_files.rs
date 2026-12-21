use crate::tools::{run, FileTools};
use std::{
    fs::File,
    path::{Path, PathBuf},
    process::Command,
};
pub struct NativeFiles;

/// 只使用 Windows 系统目录自带的 bsdtar，避免误调用当前工作目录下的同名程序。
fn system_root() -> Result<PathBuf, String> {
    std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .ok_or_else(|| "无法定位 Windows 系统目录".into())
}

/// 从系统目录加载归档工具，列表和压缩都采用独立参数传递文件名。
fn tar() -> Result<Command, String> {
    let exe = system_root()?.join("System32").join("tar.exe");
    if !exe.is_file() {
        return Err("找不到系统 tar.exe，请检查 Windows 系统组件".into());
    }
    Ok(Command::new(exe))
}
impl FileTools for NativeFiles {
    /// 在后台枚举压缩包条目，清单由公共模块逐行处理。
    fn list(path: &Path) -> Result<File, String> {
        run(tar()?.arg("-tf").arg(path), 60)
    }
    /// 在后台将归档解压至用户指定的文件夹。
    fn extract(path: &Path, dest: &Path) -> Result<(), String> {
        run(tar()?.arg("-xf").arg(path).arg("-C").arg(dest), 1800).map(drop)
    }
    /// 依据 .zip 名称自动选择 ZIP 格式，保留最外层目录并正确处理带空格的路径。
    fn zip(path: &Path, dest: &Path) -> Result<(), String> {
        run(
            tar()?
                .arg("-a")
                .arg("-cf")
                .arg(dest)
                .arg("-C")
                .arg(path.parent().ok_or("无法压缩磁盘根目录")?)
                .arg("--")
                .arg(path.file_name().ok_or("缺少文件夹名称")?),
            1800,
        )
        .map(drop)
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
