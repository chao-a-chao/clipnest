// 保留原 macOS 工具的命令、选项和回传格式；耗时操作安排到阻塞线程池。
use crate::platform_files::NativeFiles;
use md5::Md5;
use serde_json::{json, Value};
use sha1::Sha1;
use sha2::{Digest, Sha256, Sha512};
use std::{
    fs::{self, File},
    io::{BufRead, BufReader, Read, Seek},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

/// 平台只负责文件操作，文件选择、冲突命名、清单预览与哈希逻辑由两端共享。
pub trait FileTools {
    /// 返回压缩包的临时清单文件，每行一个条目。
    fn list(path: &Path) -> Result<File, String>;
    /// 将指定归档展开到目标目录。
    fn extract(path: &Path, dest: &Path) -> Result<(), String>;
    /// 将指定文件夹压缩到新 ZIP 文件。
    fn zip(path: &Path, dest: &Path) -> Result<(), String>;
    /// 在当前平台的文件管理器中定位结果。
    fn reveal(path: &Path) -> Result<(), String>;
}

/// 对清单逐行计数，超过页面预览上限后不再保留文件名，内存不随条目数增长。
fn archive_summary(mut input: impl BufRead) -> Result<Value, String> {
    let mut entries = Vec::new();
    let mut total = 0;
    while total < 500 {
        let mut line = String::new();
        if input.read_line(&mut line).map_err(|_| "无法读取工具输出")? == 0 {
            break;
        }
        entries.push(line.trim_end_matches(['\r', '\n']).to_owned());
        total += 1;
    }
    while input.skip_until(b'\n').map_err(|_| "无法读取工具输出")? > 0 {
        total += 1;
    }
    Ok(json!({"entries":entries,"total":total}))
}

/// 在独立线程调用工具或系统文件选择器，用户取消选择时向页面返回空值。
#[tauri::command]
pub async fn file_tool(
    app: tauri::AppHandle,
    action: String,
    path: Option<PathBuf>,
    dest: Option<PathBuf>,
) -> Result<Value, String> {
    let _job = crate::panel::begin_job(app)?;
    tauri::async_runtime::spawn_blocking(move || match action.as_str() {
        "pickArchive" | "pickFile" | "pickFolder" | "chooseFolder" => pick(&action),
        _ => run_tool(&action, &path.ok_or("缺少文件路径")?, dest.as_deref()),
    })
    .await
    .map_err(|_| "本机文件处理失败")?
}

/// 返回所选路径、文件名和字节数，选中压缩包时同时计算默认解压路径。
fn pick(action: &str) -> Result<Value, String> {
    let dialog = rfd::FileDialog::new();
    let choice = match action {
        "pickArchive" => dialog.set_title("选择压缩包").pick_file(),
        "pickFile" => dialog.set_title("选择要校验的文件").pick_file(),
        "pickFolder" => dialog.set_title("选择要压缩的文件夹").pick_folder(),
        _ => dialog.set_title("选择解压位置").pick_folder(),
    };
    let Some(path) = choice else {
        return Ok(Value::Null);
    };
    let mut info =
        json!({"path":path,"name":name(&path),"size":path.metadata().map(|m|m.len()).unwrap_or(0)});
    if action == "pickArchive" {
        let filename = name(&path);
        let suffix = [".tar.gz", ".tar.bz2", ".tar.xz", ".tar.lzma", ".tar.zst"]
            .into_iter()
            .find(|s| filename.to_lowercase().ends_with(s));
        let stem = suffix
            .map(|s| &filename[..filename.len() - s.len()])
            .or_else(|| path.file_stem()?.to_str())
            .unwrap_or("解压结果");
        info["defaultDest"] = json!(available_path(&path, stem, ""));
    }
    Ok(info)
}

/// 获取路径末尾的名称，用于页面展示及同目录创建文件。
fn name(path: &Path) -> &str {
    path.file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
}

/// 在源路径旁生成不重名的目标路径，已有文件不覆盖。
fn available_path(source: &Path, stem: &str, suffix: &str) -> PathBuf {
    let mut candidate = source.with_file_name(format!("{stem}{suffix}"));
    let mut index = 2;
    while candidate.exists() || candidate.is_symlink() {
        candidate = source.with_file_name(format!("{stem} {index}{suffix}"));
        index += 1;
    }
    candidate
}

/// 根据页面动作和所选路径执行本机文件工具，结果保持原有字段和列表预览上限。
fn run_tool(action: &str, path: &Path, dest: Option<&Path>) -> Result<Value, String> {
    if !path.exists() {
        return Err("找不到文件，可能已被移动或删除".into());
    }
    match action {
        "hashFile" => hashes(path),
        "listArchive" => archive_summary(BufReader::new(NativeFiles::list(path)?)),
        "extractArchive" => {
            let dest = dest.ok_or("缺少解压目录")?;
            fs::create_dir_all(dest).map_err(|_| "无法创建目标文件夹")?;
            let result = NativeFiles::extract(path, dest);
            // 沿用原生版对部分受损压缩包的处理：已产生文件时仍返回可用的解压结果。
            let files = count_files(dest);
            if files == 0 || result.as_ref().err().is_some_and(|e| e.contains("超时")) {
                result?;
            }
            Ok(json!({"dest":dest,"files":files}))
        }
        "zipFolder" => {
            if !path.is_dir() {
                return Err("请选择一个文件夹".into());
            }
            let dest = available_path(path, name(path), ".zip");
            if let Err(error) = NativeFiles::zip(path, &dest) {
                let _ = fs::remove_file(&dest);
                return Err(error);
            }
            Ok(
                json!({"path":dest,"name":name(&dest),"size":dest.metadata().map(|m|m.len()).unwrap_or(0)}),
            )
        }
        "reveal" => {
            NativeFiles::reveal(path)?;
            Ok(Value::Null)
        }
        _ => Err("未知文件工具".into()),
    }
}

/// 在指定秒数内执行系统工具，输出写到匿名临时文件，避免管道满后与等待退出互相阻塞。
pub(crate) fn run(cmd: &mut Command, seconds: u64) -> Result<File, String> {
    let mut output = tempfile::tempfile().map_err(|_| "无法创建临时文件")?;
    let mut error = tempfile::tempfile().map_err(|_| "无法创建临时文件")?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // 后台文件任务不能弹出命令行窗口。
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd
        .env("LC_ALL", "en_US.UTF-8")
        .env("COPYFILE_DISABLE", "1")
        .stdin(Stdio::null())
        .stdout(output.try_clone().map_err(|_| "无法读取输出")?)
        .stderr(error.try_clone().map_err(|_| "无法读取错误信息")?)
        .spawn()
        .map_err(|_| "无法调用系统压缩工具")?;
    let start = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|_| "无法获取工具运行状态")? {
            break status;
        }
        if start.elapsed() >= Duration::from_secs(seconds) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("压缩包处理超时，已中止".into());
        }
        std::thread::sleep(Duration::from_millis(30));
    };
    if status.success() {
        output.rewind().map_err(|_| "无法读取工具输出")?;
        return Ok(output);
    }
    // 错误输出有时包含每一个损坏路径。只读取开头的诊断信息，避免为异常压缩包分配无界内存。
    let mut bytes = Vec::new();
    error
        .rewind()
        .and_then(|_| error.take(64 * 1024).read_to_end(&mut bytes))
        .map_err(|_| "无法读取错误信息")?;
    let text = String::from_utf8_lossy(&bytes);
    let lower = text.to_lowercase();
    if ["encrypted", "password", "passphrase"]
        .iter()
        .any(|s| lower.contains(s))
    {
        return Err("压缩包已加密，暂不支持带密码的压缩包".into());
    }
    if lower.contains("unrecognized archive format") || lower.contains("not a valid") {
        return Err("无法识别的压缩格式，或文件已损坏".into());
    }
    if lower.contains("truncated") || lower.contains("unexpected end") || lower.contains("damaged")
    {
        return Err("压缩包不完整或已损坏".into());
    }
    Err(text.lines().next().unwrap_or("操作失败").to_owned())
}

/// 统计解压目录下的非目录条目，不跟随链接进入其他目录。
fn count_files(dir: &Path) -> usize {
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|item| {
            if item.file_type().is_ok_and(|ty| ty.is_dir()) {
                count_files(&item.path())
            } else {
                1
            }
        })
        .sum()
}

/// 将文件校验摘要转成定长小写十六进制字符串，保留每个字节的前导零。
fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(&mut output, "{byte:02x}").unwrap();
    }
    output
}

/// 以 1 MB 分块顺序读取一次文件，返回大小及四项校验值。
fn hashes(path: &Path) -> Result<Value, String> {
    if !path.is_file() {
        return Err("请选择文件而不是文件夹".into());
    }
    let mut file = File::open(path).map_err(|_| "无法读取该文件（可能没有权限）")?;
    let mut data = vec![0; 1024 * 1024];
    let (mut md5, mut sha1, mut sha256, mut sha512) =
        (Md5::new(), Sha1::new(), Sha256::new(), Sha512::new());
    let mut size = 0;
    loop {
        let count = file.read(&mut data).map_err(|_| "读取文件失败")?;
        if count == 0 {
            break;
        }
        size += count;
        let chunk = &data[..count];
        md5.update(chunk);
        sha1.update(chunk);
        sha256.update(chunk);
        sha512.update(chunk);
    }
    Ok(json!({"name":name(path),"size":size,
        "md5":hex(&md5.finalize()),"sha1":hex(&sha1.finalize()),
        "sha256":hex(&sha256.finalize()),"sha512":hex(&sha512.finalize())}))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 模拟大压缩包的清单，仍然准确统计所有条目，只保留前 500 项作为预览。
    #[test]
    fn listing_is_bounded() {
        let input = "内容.txt\n".repeat(50_000);
        let result = archive_summary(input.as_bytes()).unwrap();
        assert_eq!(result["total"], 50_000);
        assert_eq!(result["entries"].as_array().unwrap().len(), 500);
    }

    /// 用已知输入检查四个分块摘要，避免迁移桌面壳后界面的字段名或内容变化。
    #[test]
    fn file_hashes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("哈希 空格.txt");
        std::fs::write(&path, b"abc").unwrap();
        let data = run_tool("hashFile", &path, None).unwrap();
        assert_eq!(data["md5"], "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(data["sha1"], "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(
            data["sha256"],
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            data["sha512"],
            concat!(
                "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a",
                "2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f"
            )
        );
        assert_eq!(data["size"], 3);
    }

    /// 对临时中文目录进行真实压缩、列表和解压，原文件、同名压缩包必须保留。
    #[test]
    fn archive_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        // 父目录中的引号、变量符号及方括号也必须按文件名原样传递。
        let parent = dir.path().join("中文 [归档] '$变量 &");
        std::fs::create_dir(&parent).unwrap();
        let src = parent.join("测试 目录");
        std::fs::create_dir(&src).unwrap();
        std::fs::write(src.join("内容.txt"), "内容").unwrap();
        let old = src.with_extension("zip");
        std::fs::write(&old, b"old").unwrap();
        let zipped = run_tool("zipFolder", &src, None).unwrap();
        assert_eq!(zipped["name"], "测试 目录 2.zip");
        assert_eq!(std::fs::read(&old).unwrap(), b"old");
        let archive = Path::new(zipped["path"].as_str().unwrap());
        let list = run_tool("listArchive", archive, None).unwrap();
        assert!(list["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "测试 目录/内容.txt"));
        let out = dir.path().join("解压");
        let extracted = run_tool("extractArchive", archive, Some(&out)).unwrap();
        assert_eq!(extracted["files"], 1);
        assert_eq!(
            std::fs::read_to_string(out.join("测试 目录/内容.txt")).unwrap(),
            "内容"
        );
        assert!(run_tool("listArchive", &old, None).is_err());
    }
}
