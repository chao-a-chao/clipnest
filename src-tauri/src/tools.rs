// 保留原 macOS 工具的命令、选项和回传格式；耗时操作安排到阻塞线程池。
// 解压前先用详细清单做安全预检（路径穿越、链接逃逸、条目数/总量/压缩比上限），
// 预检不通过时不启动解压；耗时操作登记到可取消任务表，并向页面报告进度。
use crate::platform_files::NativeFiles;
use md5::Md5;
use serde_json::{json, Value};
use sha1::Sha1;
use sha2::{Digest, Sha256, Sha512};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{BufRead, BufReader, Read, Seek},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};
use tauri::Emitter;

/// 解压预检上限：条目数。超过即拒绝解压，避免条目洪泛耗尽 inode 与时间。
pub const MAX_ARCHIVE_ENTRIES: usize = 10_000;
/// 解压预检上限：全部文件条目解压后总字节数（2 GiB）。
pub const MAX_EXTRACTED_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// 解压预检上限：单个文件解压后字节数（2 GiB，与总量一致但报错更明确）。
pub const MAX_SINGLE_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// 解压预检上限：压缩比（解压后 : 压缩后）。
/// 仅对足够大的条目/总量启用（见下），避免几十 KB 高重复文本等正常小文件被误伤；
/// 小条目仍受条目数与总量上限兜底。
pub const MAX_COMPRESSION_RATIO: u64 = 100;
/// 启用压缩比检查的最小解压后字节数（16 MiB）。
pub const RATIO_CHECK_MIN_BYTES: u64 = 16 * 1024 * 1024;
/// 详细清单单行上限，防止异常条目名让预检分配无界内存。
const MAX_LISTING_LINE_BYTES: u64 = 64 * 1024;
/// 用户取消时的统一错误文案，页面据此区分“已取消”与“失败”。
pub(crate) const CANCELLED: &str = "操作已取消";
/// 进度事件名，页面在 tools.js 中监听。
pub(crate) const PROGRESS_EVENT: &str = "file-tool-progress";

/// 归档条目类型。`Other` 涵盖设备、管道、套接字及无法识别的类型，预检一律拒绝。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntryKind {
    File,
    Directory,
    Symlink,
    Hardlink,
    Other,
}

/// 平台详细清单解析出的单个条目，是预检的统一输入。
/// `compressed_size` 仅在平台能提供时有值（如 Windows 的 ZIP 清单），tar 类格式为 `None`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchiveEntry {
    pub name: String,
    pub size: u64,
    pub compressed_size: Option<u64>,
    pub kind: EntryKind,
    pub link_target: Option<String>,
}

/// 预检通过后的统计，供进度报告使用。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ArchiveStats {
    pub entries: usize,
    pub total_bytes: u64,
}

/// 错误信息里截断条目名，避免异常长名称刷屏。
fn display_name(name: &str) -> String {
    let mut shown: String = name.chars().take(80).collect();
    if name.chars().count() > 80 {
        shown.push('…');
    }
    shown
}

/// 是否为绝对路径：POSIX 根目录、UNC（`\\server\share`、`//server/share`）、
/// Windows 盘符（`C:\`、`C:/` 及盘符相对的 `C:foo`）都算，两种分隔符都识别。
fn is_absolute_like(path: &str) -> bool {
    let normalized = path.replace('\\', "/");
    let bytes = normalized.as_bytes();
    normalized.starts_with('/')
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
}

/// 按两种分隔符拆分路径组件，丢弃空组件与 `.`，保留 `..` 供调用方判定。
fn components(path: &str) -> Vec<&str> {
    path.split(['/', '\\'])
        .filter(|part| !part.is_empty() && *part != ".")
        .collect()
}

/// 校验条目名本身：拒绝空名、NUL、绝对路径，以及任何 `..` 组件
/// （包括 `a/../b` 这类最终仍在目录内的写法，正常归档不会这样命名）。
fn validate_entry_name(name: &str) -> Result<Vec<&str>, String> {
    if name.is_empty() || name.contains('\0') {
        return Err("压缩包包含名称为空或含非法字符的条目，已停止解压".into());
    }
    if is_absolute_like(name) {
        return Err(format!(
            "压缩包包含绝对路径条目「{}」，已停止解压",
            display_name(name)
        ));
    }
    let parts = components(name);
    if parts.contains(&"..") {
        return Err(format!(
            "压缩包包含路径穿越条目「{}」，已停止解压",
            display_name(name)
        ));
    }
    Ok(parts)
}

/// 解析链接目标在解压目录内的落点组件，逃逸或目标缺失/绝对时拒绝。
/// 符号链接目标相对链接所在目录解析；硬链接目标是归档内成员名，相对解压根目录解析。
fn resolved_link_components<'a>(
    entry: &'a ArchiveEntry,
    name_parts: &[&'a str],
) -> Result<Vec<&'a str>, String> {
    let Some(target) = entry.link_target.as_deref().filter(|t| !t.is_empty()) else {
        return Err(format!(
            "压缩包包含缺少链接目标的条目「{}」，已停止解压",
            display_name(&entry.name)
        ));
    };
    if target.contains('\0') || is_absolute_like(target) {
        return Err(format!(
            "压缩包包含指向解压目录外的链接「{}」→「{}」，已停止解压",
            display_name(&entry.name),
            display_name(target)
        ));
    }
    let mut stack: Vec<&str> = match entry.kind {
        EntryKind::Symlink => name_parts[..name_parts.len().saturating_sub(1)].to_vec(),
        _ => Vec::new(),
    };
    for part in components(target) {
        if part == ".." {
            if stack.pop().is_none() {
                return Err(format!(
                    "压缩包包含指向解压目录外的链接「{}」→「{}」，已停止解压",
                    display_name(&entry.name),
                    display_name(target)
                ));
            }
        } else {
            stack.push(part);
        }
    }
    Ok(stack)
}

/// 解压前预检全部条目。纯函数，不触碰文件系统，便于单测覆盖攻击样本。
/// `archive_size` 为归档文件本身大小，用于在无逐条目压缩后大小时做整体压缩比检查。
pub fn validate_entries(
    entries: &[ArchiveEntry],
    archive_size: Option<u64>,
) -> Result<ArchiveStats, String> {
    if entries.len() > MAX_ARCHIVE_ENTRIES {
        return Err(format!(
            "压缩包条目过多（{} 项，上限 {} 项），已停止解压",
            entries.len(),
            MAX_ARCHIVE_ENTRIES
        ));
    }
    let mut total: u64 = 0;
    for entry in entries {
        let name_parts = validate_entry_name(&entry.name)?;
        match entry.kind {
            EntryKind::Other => {
                return Err(format!(
                    "压缩包包含设备、管道等特殊条目「{}」，已停止解压",
                    display_name(&entry.name)
                ));
            }
            EntryKind::Symlink | EntryKind::Hardlink => {
                resolved_link_components(entry, &name_parts)?;
            }
            EntryKind::File | EntryKind::Directory => {}
        }
        if entry.kind != EntryKind::File {
            continue;
        }
        if entry.size > MAX_SINGLE_FILE_BYTES {
            return Err(format!(
                "压缩包中单个文件过大「{}」（{} 字节，上限 {} 字节），已停止解压",
                display_name(&entry.name),
                entry.size,
                MAX_SINGLE_FILE_BYTES
            ));
        }
        if let Some(compressed) = entry.compressed_size.filter(|size| *size > 0) {
            if entry.size >= RATIO_CHECK_MIN_BYTES
                && entry.size > compressed.saturating_mul(MAX_COMPRESSION_RATIO)
            {
                return Err(format!(
                    "压缩包中文件「{}」压缩比异常（解压后 {} 字节 : 压缩后 {} 字节），疑似压缩炸弹，已停止解压",
                    display_name(&entry.name),
                    entry.size,
                    compressed
                ));
            }
        }
        total = total
            .checked_add(entry.size)
            .ok_or("压缩包解压后总大小超出上限，已停止解压")?;
        if total > MAX_EXTRACTED_BYTES {
            return Err(format!(
                "压缩包解压后总大小超过上限（{} 字节），已停止解压",
                MAX_EXTRACTED_BYTES
            ));
        }
    }
    // tar 等格式没有逐条目压缩后大小，用归档文件大小做整体压缩比兜底。
    if let Some(archive) = archive_size.filter(|size| *size > 0) {
        if total >= RATIO_CHECK_MIN_BYTES && total > archive.saturating_mul(MAX_COMPRESSION_RATIO) {
            return Err("压缩包整体压缩比异常，疑似压缩炸弹，已停止解压".into());
        }
    }
    Ok(ArchiveStats {
        entries: entries.len(),
        total_bytes: total,
    })
}

/// 检查目标目录内已存在的路径组件：任一组件是符号链接都拒绝，
/// 防止条目经预先存在的链接写到解压目录外（条目自身的链接已由预检校验落点）。
fn check_dest_components(
    dest: &Path,
    parts: &[&str],
    checked: &mut HashSet<PathBuf>,
) -> Result<(), String> {
    let mut current = dest.to_path_buf();
    for part in parts {
        current.push(part);
        if !checked.insert(current.clone()) {
            continue;
        }
        if let Ok(meta) = fs::symlink_metadata(&current) {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "目标目录中已有符号链接「{}」，为避免写到目录外已停止解压；请换一个空文件夹",
                    display_name(&current.to_string_lossy())
                ));
            }
        }
    }
    Ok(())
}

/// 在解压开始前核对条目路径（及硬链接目标路径）在目标目录中的已存在组件。
fn validate_dest_paths(dest: &Path, entries: &[ArchiveEntry]) -> Result<(), String> {
    let mut checked = HashSet::new();
    for entry in entries {
        let name_parts = components(&entry.name);
        check_dest_components(dest, &name_parts, &mut checked)?;
        if entry.kind == EntryKind::Hardlink {
            // 硬链接会直接指向目标文件，目标路径经已有链接同样能逃逸。
            let target_parts = resolved_link_components(entry, &name_parts)?;
            check_dest_components(dest, &target_parts, &mut checked)?;
        }
    }
    Ok(())
}

/// 读取一行详细清单并限制长度，超限即视为异常归档。
fn read_bounded_line(input: &mut impl BufRead, line: &mut String) -> Result<usize, String> {
    line.clear();
    let read = input
        .by_ref()
        .take(MAX_LISTING_LINE_BYTES + 1)
        .read_line(line)
        .map_err(|_| "无法读取工具输出")?;
    if read as u64 > MAX_LISTING_LINE_BYTES && !line.ends_with('\n') {
        return Err("压缩包条目名称过长，已停止解压".into());
    }
    Ok(read)
}

/// 解析 `tar -tvf` 的详细清单（macOS 与 Windows 的 tar.exe 同为 bsdtar，
/// 输出格式一致；同时兼容 GNU tar 的 ISO 日期写法）。
/// 逐条目压缩后大小在该格式中不可得，`compressed_size` 为 `None`。
pub(crate) fn parse_tar_verbose(mut input: impl BufRead) -> Result<Vec<ArchiveEntry>, String> {
    let mut entries = Vec::new();
    let mut line = String::new();
    loop {
        if read_bounded_line(&mut input, &mut line)? == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            continue;
        }
        entries.push(parse_tar_verbose_line(trimmed)?);
        if entries.len() > MAX_ARCHIVE_ENTRIES {
            return Err(format!(
                "压缩包条目过多（超过 {} 项），已停止解压",
                MAX_ARCHIVE_ENTRIES
            ));
        }
    }
    Ok(entries)
}

/// 解析一行 `tar -tv` 输出。所有者/组/链接数等列数因格式而异，
/// 因此以日期列为锚点：日期前一列是大小，日期之后是名称（可含空格）。
fn parse_tar_verbose_line(line: &str) -> Result<ArchiveEntry, String> {
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let kind_char = line.chars().next().unwrap_or('?');
    // 记录每个空白分隔字段的字节范围，名称部分随后按范围整段取回。
    let bytes = line.as_bytes();
    let mut tokens: Vec<(usize, usize)> = Vec::new();
    let mut index = 0;
    while index < bytes.len() {
        while index < bytes.len() && (bytes[index] == b' ' || bytes[index] == b'\t') {
            index += 1;
        }
        if index >= bytes.len() {
            break;
        }
        let start = index;
        while index < bytes.len() && bytes[index] != b' ' && bytes[index] != b'\t' {
            index += 1;
        }
        tokens.push((start, index));
    }
    let token = |i: usize| &line[tokens[i].0..tokens[i].1];
    let mut found: Option<(usize, usize)> = None; // (大小字段下标, 名称起始字节)
    for i in 1..tokens.len() {
        if MONTHS.contains(&token(i)) && i + 2 < tokens.len() {
            let day_ok = token(i + 1)
                .parse::<u32>()
                .is_ok_and(|day| (1..=31).contains(&day));
            let third = token(i + 2);
            if day_ok && (third.parse::<u32>().is_ok() || third.contains(':')) {
                found = Some((i - 1, tokens[i + 2].1));
                break;
            }
        }
        if is_iso_date(token(i)) && i + 1 < tokens.len() && token(i + 1).contains(':') {
            found = Some((i - 1, tokens[i + 1].1));
            break;
        }
    }
    let (size_index, name_start) = found.ok_or("无法解析压缩包清单，已停止解压")?;
    let size: u64 = token(size_index)
        .parse()
        .map_err(|_| "无法解析压缩包清单，已停止解压")?;
    let rest = line[name_start..].trim_start_matches([' ', '\t']);
    if rest.is_empty() {
        return Err("无法解析压缩包清单，已停止解压".into());
    }
    let (kind, name, link_target) = match kind_char {
        '-' => (EntryKind::File, rest.to_owned(), None),
        'd' => (EntryKind::Directory, rest.to_owned(), None),
        'l' => {
            let (name, target) = split_link(rest, " -> ")?;
            (EntryKind::Symlink, name, Some(target))
        }
        'h' => {
            if rest.contains(" link to ") {
                let (name, target) = split_link(rest, " link to ")?;
                (EntryKind::Hardlink, name, Some(target))
            } else {
                // 无目标的硬链接行交给预检拒绝，不在此猜测。
                (EntryKind::Hardlink, rest.to_owned(), None)
            }
        }
        _ => (EntryKind::Other, rest.to_owned(), None),
    };
    Ok(ArchiveEntry {
        name,
        size,
        compressed_size: None,
        kind,
        link_target,
    })
}

fn is_iso_date(token: &str) -> bool {
    let bytes = token.as_bytes();
    token.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && token
            .chars()
            .filter(|c| *c != '-')
            .all(|c| c.is_ascii_digit())
}

/// 拆分链接行的名称与目标。分隔符出现多次时名称/目标边界无法确定，
/// 为避免把绝对目标误读成相对路径，直接拒绝该归档。
fn split_link(rest: &str, separator: &str) -> Result<(String, String), String> {
    let mut parts = rest.split(separator);
    let name = parts.next().unwrap_or_default();
    let target = parts
        .next()
        .ok_or("无法解析压缩包清单中的链接条目，已停止解压")?;
    if parts.next().is_some() {
        return Err("压缩包链接条目名称或目标包含分隔符，无法安全确认，已停止解压".into());
    }
    Ok((name.to_owned(), target.to_owned()))
}

/// 解析平台层输出的详细清单 TSV：`类型 \t 大小 \t 压缩后大小或- \t 名称 \t 链接目标`，
/// 名称与目标中的反斜杠、制表、换行经转义（见 windows_files.rs 的 ZIP 清单脚本）。
pub(crate) fn parse_detailed_tsv(mut input: impl BufRead) -> Result<Vec<ArchiveEntry>, String> {
    let mut entries = Vec::new();
    let mut line = String::new();
    loop {
        if read_bounded_line(&mut input, &mut line)? == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            continue;
        }
        let fields: Vec<&str> = trimmed.split('\t').collect();
        if fields.len() < 4 {
            return Err("无法解析压缩包清单，已停止解压".into());
        }
        let kind = match fields[0] {
            "f" | "-" => EntryKind::File,
            "d" => EntryKind::Directory,
            "l" => EntryKind::Symlink,
            "h" => EntryKind::Hardlink,
            _ => EntryKind::Other,
        };
        let size: u64 = fields[1]
            .parse()
            .map_err(|_| "无法解析压缩包清单，已停止解压")?;
        let compressed_size = match fields[2] {
            "-" | "" => None,
            value => Some(
                value
                    .parse()
                    .map_err(|_| "无法解析压缩包清单，已停止解压")?,
            ),
        };
        let link_target = fields
            .get(4)
            .map(|value| unescape_field(value))
            .filter(|value| !value.is_empty());
        entries.push(ArchiveEntry {
            name: unescape_field(fields[3]),
            size,
            compressed_size,
            kind,
            link_target,
        });
        if entries.len() > MAX_ARCHIVE_ENTRIES {
            return Err(format!(
                "压缩包条目过多（超过 {} 项），已停止解压",
                MAX_ARCHIVE_ENTRIES
            ));
        }
    }
    Ok(entries)
}

/// 还原详细清单字段中的 `\\`、`\t`、`\n`、`\r` 转义。
fn unescape_field(value: &str) -> String {
    let mut output = String::with_capacity(value.len());
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            output.push(ch);
            continue;
        }
        match chars.next() {
            Some('t') => output.push('\t'),
            Some('n') => output.push('\n'),
            Some('r') => output.push('\r'),
            Some('\\') => output.push('\\'),
            Some(other) => output.push(other),
            None => output.push('\\'),
        }
    }
    output
}

/// 锁中毒时取回内部值：进度/取消是尽力而为的旁路，不能让任务本身崩溃。
fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

/// 一次耗时文件任务的共享状态：取消标志、进度阶段与事件出口。
/// 克隆后传入阻塞线程与平台层，`run` 的等待循环与哈希分块循环都会检查取消。
#[derive(Clone)]
pub struct ToolJob {
    id: String,
    action: String,
    cancel: Arc<AtomicBool>,
    app: Option<tauri::AppHandle>,
    started: Instant,
    state: Arc<Mutex<ProgressState>>,
    last_emit: Arc<Mutex<Option<Instant>>>,
    probe_path: Arc<Mutex<Option<PathBuf>>>,
}

struct ProgressState {
    phase: String,
    message: String,
    done: Option<u64>,
    total: Option<u64>,
    unit: Option<&'static str>,
}

impl ToolJob {
    fn new(
        id: String,
        action: String,
        cancel: Arc<AtomicBool>,
        app: Option<tauri::AppHandle>,
    ) -> Self {
        Self {
            id,
            action,
            cancel,
            app,
            started: Instant::now(),
            state: Arc::new(Mutex::new(ProgressState {
                phase: "running".into(),
                message: "正在处理…".into(),
                done: None,
                total: None,
                unit: None,
            })),
            last_emit: Arc::new(Mutex::new(None)),
            probe_path: Arc::new(Mutex::new(None)),
        }
    }

    /// 不登记、不发事件的任务（文件选择、定位及单元测试使用）。
    pub(crate) fn detached(action: &str) -> Self {
        Self::new(
            "detached".into(),
            action.to_owned(),
            Arc::new(AtomicBool::new(false)),
            None,
        )
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }

    pub fn check_cancelled(&self) -> Result<(), String> {
        if self.is_cancelled() {
            Err(CANCELLED.into())
        } else {
            Ok(())
        }
    }

    /// 切换阶段并立即报告（如预检、解压、压缩、哈希）。
    pub fn set_phase(
        &self,
        phase: &str,
        message: &str,
        done: Option<u64>,
        total: Option<u64>,
        unit: Option<&'static str>,
    ) {
        {
            let mut state = lock(&self.state);
            state.phase = phase.to_owned();
            state.message = message.to_owned();
            state.done = done;
            state.total = total;
            state.unit = unit;
        }
        self.emit(true);
    }

    /// 更新已完成量（哈希字节数等），报告频率由内部节流。
    pub fn progress(&self, done: u64, total: Option<u64>) {
        {
            let mut state = lock(&self.state);
            state.done = Some(done);
            if total.is_some() {
                state.total = total;
            }
        }
        self.emit(total.is_some_and(|total| done >= total));
    }

    /// 指定一个输出文件，心跳时以其当前大小作为已完成量（压缩为 ZIP 时使用）。
    pub fn set_probe_path(&self, path: PathBuf) {
        *lock(&self.probe_path) = Some(path);
    }

    /// `run` 等待子进程期间的心跳：刷新探针文件大小并节流报告，
    /// 让页面能显示已用时与取消按钮，长时间无输出的工具也不会显得卡死。
    pub fn heartbeat(&self) {
        if let Some(path) = lock(&self.probe_path).clone() {
            if let Ok(meta) = fs::metadata(&path) {
                lock(&self.state).done = Some(meta.len());
            }
        }
        self.emit(false);
    }

    /// 任务结束时报告最终阶段，页面据此收起进度与取消按钮。
    fn finish(&self, result: &Result<Value, String>) {
        match result {
            Ok(_) => self.set_phase("done", "操作完成", None, None, None),
            Err(error) if error == CANCELLED => {
                self.set_phase("cancelled", CANCELLED, None, None, None)
            }
            Err(error) => self.set_phase("error", error, None, None, None),
        }
    }

    fn emit(&self, force: bool) {
        let Some(app) = &self.app else {
            return;
        };
        {
            let mut last = lock(&self.last_emit);
            if !force && last.is_some_and(|at| at.elapsed() < Duration::from_millis(150)) {
                return;
            }
            *last = Some(Instant::now());
        }
        let (phase, message, done, total, unit) = {
            let state = lock(&self.state);
            (
                state.phase.clone(),
                state.message.clone(),
                state.done,
                state.total,
                state.unit,
            )
        };
        // 压缩时 done 是已写入的压缩后字节、total 是源文件总量，两者不可比，不给百分比。
        let percent = match (done, total) {
            (Some(done), Some(total)) if total > 0 && phase != "compressing" => {
                Some((done as f64 * 100.0 / total as f64).min(100.0))
            }
            _ => None,
        };
        let _ = app.emit_to(
            "main",
            PROGRESS_EVENT,
            json!({
                "jobId": self.id,
                "action": self.action,
                "phase": phase,
                "message": message,
                "done": done,
                "total": total,
                "unit": unit,
                "percent": percent,
                "elapsedMs": self.started.elapsed().as_millis() as u64,
            }),
        );
    }
}

/// 正在运行的可取消任务表：任务标识 → 取消标志。
static ACTIVE_JOBS: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();
static NEXT_JOB_ID: AtomicU64 = AtomicU64::new(1);

fn active_jobs() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    ACTIVE_JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 登记句柄，析构时自动从任务表注销，所有成功/失败/取消路径均生效。
struct JobRegistration(String);

impl Drop for JobRegistration {
    fn drop(&mut self) {
        lock(active_jobs()).remove(&self.0);
    }
}

fn register_job(id: &str) -> Result<(Arc<AtomicBool>, JobRegistration), String> {
    let cancel = Arc::new(AtomicBool::new(false));
    let mut jobs = lock(active_jobs());
    if jobs.contains_key(id) {
        return Err("已有相同的文件任务正在运行".into());
    }
    jobs.insert(id.to_owned(), cancel.clone());
    Ok((cancel, JobRegistration(id.to_owned())))
}

/// 取消正在运行的文件任务。带 `jobId` 时只取消该任务；
/// 不带时取消全部（页面状态丢失时的兜底）。返回是否确实取消了任务。
#[tauri::command]
pub fn cancel_file_tool(job_id: Option<String>) -> Result<bool, String> {
    let jobs = lock(active_jobs());
    match job_id.as_deref().filter(|id| !id.is_empty()) {
        Some(id) => match jobs.get(id) {
            Some(flag) => {
                flag.store(true, Ordering::SeqCst);
                Ok(true)
            }
            None => Ok(false),
        },
        None => {
            let mut any = false;
            for flag in jobs.values() {
                flag.store(true, Ordering::SeqCst);
                any = true;
            }
            Ok(any)
        }
    }
}

/// 平台只负责文件操作，文件选择、冲突命名、清单预览、预检与哈希逻辑由两端共享。
pub trait FileTools {
    /// 返回压缩包的临时清单文件，每行一个条目名（页面预览用）。
    fn list(path: &Path, job: &ToolJob) -> Result<File, String>;
    /// 返回带类型/大小/链接目标的详细条目，供解压前预检。
    fn list_detailed(path: &Path, job: &ToolJob) -> Result<Vec<ArchiveEntry>, String>;
    /// 将指定归档展开到目标目录。调用前已通过预检。
    fn extract(path: &Path, dest: &Path, job: &ToolJob) -> Result<(), String>;
    /// 将指定文件夹压缩到新 ZIP 文件。
    fn zip(path: &Path, dest: &Path, job: &ToolJob) -> Result<(), String>;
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
/// 解压/压缩/哈希/清单登记为可取消任务：页面可传 `jobId` 以便取消与对齐进度事件，
/// 未传时由本机生成。进度经 `file-tool-progress` 事件报告。
#[tauri::command]
pub async fn file_tool(
    app: tauri::AppHandle,
    action: String,
    path: Option<PathBuf>,
    dest: Option<PathBuf>,
    job_id: Option<String>,
) -> Result<Value, String> {
    let _job = crate::panel::begin_job(app.clone())?;
    let cancellable = matches!(
        action.as_str(),
        "extractArchive" | "zipFolder" | "hashFile" | "listArchive"
    );
    let (job, _registration) = if cancellable {
        let id = match job_id.filter(|id| !id.trim().is_empty()) {
            Some(id) => {
                if id.len() > 128
                    || !id
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                {
                    return Err("任务标识无效".into());
                }
                id
            }
            None => format!("job-{}", NEXT_JOB_ID.fetch_add(1, Ordering::Relaxed)),
        };
        let (cancel, registration) = register_job(&id)?;
        (
            ToolJob::new(id, action.clone(), cancel, Some(app)),
            Some(registration),
        )
    } else {
        (ToolJob::detached(&action), None)
    };
    let task_job = job.clone();
    let result = tauri::async_runtime::spawn_blocking(move || match action.as_str() {
        "pickArchive" | "pickFile" | "pickFolder" | "chooseFolder" => pick(&action),
        _ => run_tool(
            &action,
            &path.ok_or("缺少文件路径")?,
            dest.as_deref(),
            &task_job,
        ),
    })
    .await
    .map_err(|_| "本机文件处理失败")?;
    if cancellable {
        job.finish(&result);
    }
    result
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
fn run_tool(
    action: &str,
    path: &Path,
    dest: Option<&Path>,
    job: &ToolJob,
) -> Result<Value, String> {
    if !path.exists() {
        return Err("找不到文件，可能已被移动或删除".into());
    }
    match action {
        "hashFile" => hashes(path, job),
        "listArchive" => archive_summary(BufReader::new(NativeFiles::list(path, job)?)),
        "extractArchive" => {
            let dest = dest.ok_or("缺少解压目录")?;
            // 先详细清单预检再创建目标目录：不安全的归档不启动解压，也不留空目录。
            job.set_phase("preflight", "正在检查压缩包内容…", None, None, None);
            let entries = NativeFiles::list_detailed(path, job)?;
            job.check_cancelled()?;
            let archive_size = path.metadata().map(|meta| meta.len()).ok();
            let stats = validate_entries(&entries, archive_size)?;
            job.set_phase(
                "preflight",
                &format!(
                    "检查通过：共 {} 项，解压后约 {} 字节",
                    stats.entries, stats.total_bytes
                ),
                Some(stats.entries as u64),
                Some(stats.entries as u64),
                Some("entries"),
            );
            fs::create_dir_all(dest).map_err(|_| "无法创建目标文件夹")?;
            validate_dest_paths(dest, &entries)?;
            job.check_cancelled()?;
            job.set_phase(
                "extracting",
                "正在解压…",
                None,
                Some(stats.entries as u64),
                Some("entries"),
            );
            let result = NativeFiles::extract(path, dest, job);
            // 沿用原生版对部分受损压缩包的处理：已产生文件时仍返回可用的解压结果。
            // 但超时与用户取消必须如实报错，不能把半成品当作成功。
            let files = count_files(dest);
            if files == 0
                || result
                    .as_ref()
                    .err()
                    .is_some_and(|e| e.contains("超时") || e == CANCELLED)
            {
                result?;
            }
            Ok(json!({"dest":dest,"files":files}))
        }
        "zipFolder" => {
            if !path.is_dir() {
                return Err("请选择一个文件夹".into());
            }
            let dest = available_path(path, name(path), ".zip");
            job.set_phase(
                "compressing",
                "正在压缩…",
                Some(0),
                dir_total_bytes(path),
                Some("bytes"),
            );
            job.set_probe_path(dest.clone());
            let result = NativeFiles::zip(path, &dest, job).and_then(|()| job.check_cancelled());
            if let Err(error) = result {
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
/// 等待期间检查取消标志并发送进度心跳；取消或超时都会终止子进程。
pub(crate) fn run(cmd: &mut Command, seconds: u64, job: &ToolJob) -> Result<File, String> {
    job.check_cancelled()?;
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
        if job.is_cancelled() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(CANCELLED.into());
        }
        if start.elapsed() >= Duration::from_secs(seconds) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("压缩包处理超时，已中止".into());
        }
        job.heartbeat();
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

/// 估算待压缩文件夹的源文件总量，供进度显示；条目过多或读取失败时放弃估算。
fn dir_total_bytes(dir: &Path) -> Option<u64> {
    let mut total: u64 = 0;
    let mut seen: usize = 0;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        for item in fs::read_dir(&current).ok()?.flatten() {
            seen += 1;
            if seen > 200_000 {
                return None;
            }
            let Ok(kind) = item.file_type() else {
                continue;
            };
            if kind.is_dir() {
                stack.push(item.path());
            } else if kind.is_file() {
                total = total.saturating_add(item.metadata().map(|meta| meta.len()).unwrap_or(0));
            }
        }
    }
    Some(total)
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
/// 每块检查取消并报告已读字节进度。
fn hashes(path: &Path, job: &ToolJob) -> Result<Value, String> {
    if !path.is_file() {
        return Err("请选择文件而不是文件夹".into());
    }
    let total = path.metadata().map(|meta| meta.len()).ok();
    job.set_phase("hashing", "正在计算哈希…", Some(0), total, Some("bytes"));
    let mut file = File::open(path).map_err(|_| "无法读取该文件（可能没有权限）")?;
    let mut data = vec![0; 1024 * 1024];
    let (mut md5, mut sha1, mut sha256, mut sha512) =
        (Md5::new(), Sha1::new(), Sha256::new(), Sha512::new());
    let mut size: u64 = 0;
    loop {
        job.check_cancelled()?;
        let count = file.read(&mut data).map_err(|_| "读取文件失败")?;
        if count == 0 {
            break;
        }
        size += count as u64;
        let chunk = &data[..count];
        md5.update(chunk);
        sha1.update(chunk);
        sha256.update(chunk);
        sha512.update(chunk);
        job.progress(size, total);
    }
    Ok(json!({"name":name(path),"size":size,
        "md5":hex(&md5.finalize()),"sha1":hex(&sha1.finalize()),
        "sha256":hex(&sha256.finalize()),"sha512":hex(&sha512.finalize())}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str, kind: EntryKind, size: u64) -> ArchiveEntry {
        ArchiveEntry {
            name: name.to_owned(),
            size,
            compressed_size: None,
            kind,
            link_target: None,
        }
    }

    fn link(name: &str, kind: EntryKind, target: &str) -> ArchiveEntry {
        ArchiveEntry {
            link_target: Some(target.to_owned()),
            ..entry(name, kind, 0)
        }
    }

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
        let data = run_tool("hashFile", &path, None, &ToolJob::detached("hashFile")).unwrap();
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
        let job = ToolJob::detached("test");
        let zipped = run_tool("zipFolder", &src, None, &job).unwrap();
        assert_eq!(zipped["name"], "测试 目录 2.zip");
        assert_eq!(std::fs::read(&old).unwrap(), b"old");
        let archive = Path::new(zipped["path"].as_str().unwrap());
        let list = run_tool("listArchive", archive, None, &job).unwrap();
        assert!(list["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v == "测试 目录/内容.txt"));
        let out = dir.path().join("解压");
        let extracted = run_tool("extractArchive", archive, Some(&out), &job).unwrap();
        assert_eq!(extracted["files"], 1);
        assert_eq!(
            std::fs::read_to_string(out.join("测试 目录/内容.txt")).unwrap(),
            "内容"
        );
        assert!(run_tool("listArchive", &old, None, &job).is_err());
    }

    /// 绝对路径、盘符、UNC 与各种 `..` 穿越写法都必须在解压前被拒绝。
    #[test]
    fn validate_rejects_absolute_and_traversal() {
        for name in [
            "/etc/passwd",
            "\\etc\\passwd",
            "C:\\Windows\\evil.dll",
            "C:/Windows/evil.dll",
            "C:evil.dll",
            "\\\\server\\share\\evil",
            "//server/share/evil",
            "../evil",
            "..\\evil",
            "a/../../evil",
            "a\\..\\..\\evil",
            "a/../b",
            "",
        ] {
            let entries = [entry(name, EntryKind::File, 1)];
            assert!(
                validate_entries(&entries, None).is_err(),
                "应拒绝条目名: {name:?}"
            );
        }
    }

    /// 指向解压目录外的符号/硬链接（绝对或相对逃逸）必须被拒绝，缺目标同样拒绝。
    #[test]
    fn validate_rejects_escaping_links() {
        for bad in [
            link("link", EntryKind::Symlink, "/etc"),
            link("link", EntryKind::Symlink, "C:\\Windows"),
            link("link", EntryKind::Symlink, "\\\\server\\share"),
            link("link", EntryKind::Symlink, "../escape"),
            link("link", EntryKind::Symlink, "a/../../escape"),
            link("dir/link", EntryKind::Symlink, "../../escape"),
            link("dir/link", EntryKind::Symlink, "..\\..\\escape"),
            link("hard", EntryKind::Hardlink, "../escape"),
            link("hard", EntryKind::Hardlink, "/etc/passwd"),
            link("dir/hard", EntryKind::Hardlink, "../escape"),
            entry("link", EntryKind::Symlink, 0),
            entry("hard", EntryKind::Hardlink, 0),
            entry("dev/null", EntryKind::Other, 0),
        ] {
            assert!(
                validate_entries(&[bad.clone()], None).is_err(),
                "应拒绝链接条目: {bad:?}"
            );
        }
    }

    /// 正常嵌套路径、目录内链接与中文/空格名称必须放行。
    #[test]
    fn validate_allows_safe_entries() {
        let entries = [
            entry("./", EntryKind::Directory, 0),
            entry("测试 目录/", EntryKind::Directory, 0),
            entry("测试 目录/内容 文件.txt", EntryKind::File, 6),
            entry("a/b/c.txt", EntryKind::File, 1),
            link("dir/link", EntryKind::Symlink, "../a/b/c.txt"),
            link("link", EntryKind::Symlink, "a/b"),
            link("dir/self", EntryKind::Symlink, "."),
            link("dir/hard", EntryKind::Hardlink, "a/b/c.txt"),
            link("hard", EntryKind::Hardlink, "测试 目录/内容 文件.txt"),
        ];
        let stats = validate_entries(&entries, Some(1024)).unwrap();
        assert_eq!(stats.entries, entries.len());
        assert_eq!(stats.total_bytes, 7);
    }

    /// 条目数、总量、单文件与压缩比上限分别触发，且小文件高压缩比不误伤。
    #[test]
    fn validate_limits() {
        let many: Vec<ArchiveEntry> = (0..=MAX_ARCHIVE_ENTRIES)
            .map(|i| entry(&format!("f{i}.txt"), EntryKind::File, 1))
            .collect();
        assert!(validate_entries(&many, None).is_err());

        let half = MAX_EXTRACTED_BYTES / 2 + 1;
        let total = [
            entry("a.bin", EntryKind::File, half),
            entry("b.bin", EntryKind::File, half),
        ];
        assert!(validate_entries(&total, None).is_err());

        let single = [entry("big.bin", EntryKind::File, MAX_SINGLE_FILE_BYTES + 1)];
        assert!(validate_entries(&single, None).is_err());

        // 逐条目压缩比：20 MiB 只占 100 KiB，超过 100:1。
        let mut bomb = entry("bomb.bin", EntryKind::File, 20 * 1024 * 1024);
        bomb.compressed_size = Some(100 * 1024);
        assert!(validate_entries(&[bomb], None).is_err());

        // 无逐条目压缩后大小时用归档整体大小兜底。
        let bomb = entry("bomb.bin", EntryKind::File, 20 * 1024 * 1024);
        assert!(validate_entries(&[bomb], Some(100 * 1024)).is_err());

        // 小文件即使压缩比高也不拒绝，避免误伤高重复文本。
        let mut small = entry("small.txt", EntryKind::File, 100 * 1024);
        small.compressed_size = Some(100);
        assert!(validate_entries(&[small], Some(100)).is_ok());
    }

    /// bsdtar 与 GNU tar 两种详细清单格式都能解析出类型、大小与链接目标。
    #[test]
    fn parse_tar_verbose_formats() {
        let listing = concat!(
            "drwxr-xr-x  0 user group        0 Jan  1  2020 测试 目录/\n",
            "-rw-r--r--  0 user group      123 Jan  1 12:34 测试 目录/内容 文件.txt\n",
            "lrwxr-xr-x  0 user group        0 Jan  1  2020 link -> 测试 目录\n",
            "hrw-r--r--  0 user group        0 Jan  1  2020 hard link to 测试 目录/内容 文件.txt\n",
            "-rw-r--r-- user/group      456 2020-01-01 00:00 gnu.txt\n",
            "crw-r--r--  0 user group        0 Jan  1  2020 dev/null\n",
        );
        let entries = parse_tar_verbose(listing.as_bytes()).unwrap();
        assert_eq!(entries.len(), 6);
        assert_eq!(entries[0].kind, EntryKind::Directory);
        assert_eq!(entries[1].kind, EntryKind::File);
        assert_eq!(entries[1].size, 123);
        assert_eq!(entries[1].name, "测试 目录/内容 文件.txt");
        assert_eq!(entries[2].kind, EntryKind::Symlink);
        assert_eq!(entries[2].link_target.as_deref(), Some("测试 目录"));
        assert_eq!(entries[3].kind, EntryKind::Hardlink);
        assert_eq!(
            entries[3].link_target.as_deref(),
            Some("测试 目录/内容 文件.txt")
        );
        assert_eq!(entries[4].size, 456);
        assert_eq!(entries[5].kind, EntryKind::Other);
        // 设备条目应让整包预检失败。
        assert!(validate_entries(&entries, None).is_err());
    }

    /// 链接行含多个分隔符时边界无法确定，必须拒绝而不是猜测。
    #[test]
    fn parse_tar_verbose_rejects_ambiguous_link() {
        let listing = "lrwxr-xr-x  0 user group 0 Jan  1  2020 a -> b -> /etc\n";
        assert!(parse_tar_verbose(listing.as_bytes()).is_err());
        assert!(parse_tar_verbose("not a listing\n".as_bytes()).is_err());
    }

    /// Windows ZIP 详细清单 TSV：类型、压缩后大小、转义名称与链接目标。
    #[test]
    fn parse_detailed_tsv_entries() {
        let listing = "d\t0\t0\t目录/\n\
                       f\t123\t45\t目录/内容\\t文件.txt\n\
                       l\t3\t3\tlink\t目录\n\
                       x\t0\t0\t特殊条目\n";
        let entries = parse_detailed_tsv(listing.as_bytes()).unwrap();
        assert_eq!(entries.len(), 4);
        assert_eq!(entries[1].size, 123);
        assert_eq!(entries[1].compressed_size, Some(45));
        assert_eq!(entries[1].name, "目录/内容\t文件.txt");
        assert_eq!(entries[2].kind, EntryKind::Symlink);
        assert_eq!(entries[2].link_target.as_deref(), Some("目录"));
        assert_eq!(entries[3].kind, EntryKind::Other);
    }

    /// 取消标志能中断哈希，任务表登记/注销与按标识取消行为正确。
    #[test]
    fn cancellation_and_registry() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.bin");
        std::fs::write(&path, vec![7u8; 4096]).unwrap();
        let job = ToolJob::detached("hashFile");
        job.cancel.store(true, Ordering::SeqCst);
        assert_eq!(hashes(&path, &job).unwrap_err(), CANCELLED);

        let id = format!("test-job-{}", std::process::id());
        let (flag, registration) = register_job(&id).unwrap();
        assert!(register_job(&id).is_err());
        assert!(cancel_file_tool(Some(id.clone())).unwrap());
        assert!(flag.load(Ordering::SeqCst));
        drop(registration);
        assert!(!cancel_file_tool(Some(id)).unwrap());
    }

    /// 目标目录中预先存在的符号链接组件会让解压在开始前被拒绝。
    #[cfg(unix)]
    #[test]
    fn dest_symlink_component_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("out");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&dest).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, dest.join("link")).unwrap();
        let evil = [entry("link/evil.txt", EntryKind::File, 1)];
        assert!(validate_dest_paths(&dest, &evil).is_err());
        let safe = [entry("plain/evil.txt", EntryKind::File, 1)];
        assert!(validate_dest_paths(&dest, &safe).is_ok());
    }
}
