// 此模块只处理本地历史。系统剪贴板和窗口事件由各平台适配层负责。
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    io::{Cursor, Write},
    path::Path,
    time::SystemTime,
};

pub const LIMIT: i64 = 100;
/// 单条记录字节上限。超过时不入库并通过监听提示说明，避免一张超大图或超长文本挤掉全部历史。
pub const MAX_ITEM_BYTES: i64 = 32 * 1024 * 1024;
/// 历史总字节上限（正文与图片原图合计）。100 条大图也不能把数据库无限撑大。
pub const MAX_TOTAL_BYTES: i64 = 128 * 1024 * 1024;

/// 历史容量限制。生产使用默认值，测试可注入更小的上限验证淘汰与去重。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    pub max_items: i64,
    pub max_item_bytes: i64,
    pub max_total_bytes: i64,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_items: LIMIT,
            max_item_bytes: MAX_ITEM_BYTES,
            max_total_bytes: MAX_TOTAL_BYTES,
        }
    }
}

/// 历史条数与占用字节的汇总，供设置页与脱敏诊断报告使用，不包含任何正文。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryStats {
    pub count: i64,
    pub bytes: i64,
    pub pinned_count: i64,
}

/// 内容哈希：种类与正文/原图共同参与，文本与同名字符串图片不会误判为重复。
fn content_hash(kind: &str, text: &str, payload: Option<&[u8]>) -> String {
    let mut hasher = Sha256::new();
    hasher.update(kind.as_bytes());
    hasher.update([0]);
    // 图片的 text 只是大小标签，真正的身份是原图字节；文件记录的身份是路径清单。
    if kind == "text" || kind == "link" {
        hasher.update(text.as_bytes());
    }
    if let Some(bytes) = payload {
        hasher.update([0]);
        hasher.update(bytes);
    }
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[derive(Debug, PartialEq, Clone)]
pub enum Content {
    Text(String),
    Image(Vec<u8>),
    Files(Vec<String>),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    pub id: i64,
    pub kind: String,
    pub source: String,
    pub created_at: i64,
    pub text: String,
    pub meta: String,
    pub pinned: bool,
    pub thumbnail: String,
    pub bytes: i64,
    pub matched: bool,
    /// 图片的离线文字识别结果；非图片记录始终为空。
    pub ocr: String,
    /// 图片是否已完成识别（包括识别结果为空的情况），避免重复识别。
    pub ocr_done: bool,
}

pub struct History {
    conn: Connection,
    limits: Limits,
}

impl History {
    /// 两个进程按同一标识找到历史库，常驻进程无需初始化 Tauri 或打开网页。
    pub fn local() -> Result<Self, String> {
        let dir = dirs::data_dir()
            .ok_or("无法定位应用数据目录")?
            .join(env!("CLIPNEST_IDENTIFIER"))
            .join("clipboard");
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder
            .recursive(true)
            .create(&dir)
            .map_err(|_| "无法创建剪贴板历史目录")?;
        Self::open(&dir.join("history.sqlite3"))
    }

    /// 打开指定的本机文件并建立独立的历史表，首次运行没有任何预置记录。
    pub fn open(path: &Path) -> Result<Self, String> {
        Self::open_with_limits(path, Limits::default())
    }

    /// 以指定容量限制打开历史库。旧库会自动补上哈希与字节数列并回填，不丢已有记录。
    pub fn open_with_limits(path: &Path, limits: Limits) -> Result<Self, String> {
        let mut conn = Connection::open(path).map_err(db_error)?;
        // 采集与面板分用连接。限制页缓存，避免遍历大图片后继续常驻大量数据库页；
        // busy_timeout 让双进程短暂并发写时等待而不是直接报 database is locked。
        conn.execute_batch(
            "PRAGMA cache_size = -512;
             PRAGMA busy_timeout = 5000;
             PRAGMA secure_delete = ON;
             PRAGMA auto_vacuum = FULL;
             CREATE TABLE IF NOT EXISTS clips (
               id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
               source TEXT NOT NULL, created_at INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
               text TEXT NOT NULL, meta TEXT NOT NULL, thumbnail TEXT NOT NULL, payload BLOB,
               content_hash TEXT, byte_size INTEGER NOT NULL DEFAULT 0,
               ocr_text TEXT NOT NULL DEFAULT '', ocr_done INTEGER NOT NULL DEFAULT 0
             );",
        )
        .map_err(db_error)?;
        migrate(&mut conn)?;
        Ok(Self { conn, limits })
    }

    /// 当前生效的容量限制，供诊断报告展示。
    pub fn limits(&self) -> Limits {
        self.limits
    }

    /// 条数、总字节与固定条数汇总。只读聚合，不触碰正文内容。
    pub fn stats(&self) -> Result<HistoryStats, String> {
        self.conn
            .query_row(
                "SELECT count(*), coalesce(sum(byte_size),0), coalesce(sum(pinned),0) FROM clips",
                [],
                |row| {
                    Ok(HistoryStats {
                        count: row.get(0)?,
                        bytes: row.get(1)?,
                        pinned_count: row.get(2)?,
                    })
                },
            )
            .map_err(db_error)
    }

    /// 从来源应用的一次复制中生成一条记录。图片保留原始字节，文件只记录路径。
    pub fn insert(&mut self, source: &str, content: Content) -> Result<(), String> {
        let created_at = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64;
        let (kind, text, meta, payload) = match content {
            Content::Text(text) => {
                let link = !text.trim().contains(char::is_whitespace)
                    && tauri::Url::parse(text.trim())
                        .is_ok_and(|u| matches!(u.scheme(), "http" | "https"));
                let meta = format!(
                    "{} 字符 · {} 行",
                    text.chars().count(),
                    text.split('\n').count()
                );
                (if link { "link" } else { "text" }, text, meta, None)
            }
            Content::Files(paths) => {
                let payload = serde_json::to_vec(&paths).map_err(|_| "文件路径保存失败")?;
                (
                    "file",
                    paths.join("\n"),
                    format!("{} 个文件或文件夹", paths.len()),
                    Some(payload),
                )
            }
            Content::Image(bytes) => {
                // 后台只解析图片尺寸，避免每次截图都在常驻进程展开整张位图。
                let dimensions = image::ImageReader::new(Cursor::new(&bytes))
                    .with_guessed_format()
                    .map_err(|_| "无法识别剪贴板图片")?
                    .into_dimensions()
                    .map_err(|_| "无法读取剪贴板图片")?;
                let meta = format!("{} × {} 像素", dimensions.0, dimensions.1);
                (
                    "image",
                    format!("{} KB", bytes.len().div_ceil(1024)),
                    meta,
                    Some(bytes),
                )
            }
        };
        let byte_size = text.len() as i64 + payload.as_ref().map_or(0, |p| p.len() as i64);
        if byte_size > self.limits.max_item_bytes {
            return Err(format!(
                "这条内容有 {} MiB，超过单条上限 {} MiB，未记入历史",
                (byte_size + 1024 * 1024 - 1) / (1024 * 1024),
                self.limits.max_item_bytes / (1024 * 1024)
            ));
        }
        let hash = content_hash(kind, &text, payload.as_deref());
        let tx = self.conn.transaction().map_err(db_error)?;
        // 重复复制同一内容时不新增：删掉旧记录后以新编号重新插入，等于置顶；
        // 固定状态随之保留，来源与时间更新为本次复制。面板靠新编号拿到完整预览。
        // 重复复制同一内容时保留固定状态与已完成的 OCR 结果，避免重新识别同一张图片。
        let (pinned, previous_ocr, previous_ocr_done): (i64, String, i64) = tx
            .query_row(
                "SELECT coalesce(max(pinned),0),
                        coalesce(max(CASE WHEN ocr_done=1 THEN ocr_text END),''),
                        coalesce(max(ocr_done),0)
                 FROM clips WHERE content_hash=?1",
                params![&hash],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(db_error)?;
        tx.execute("DELETE FROM clips WHERE content_hash=?1", params![&hash])
            .map_err(db_error)?;
        // 非图片记录无需识别，直接视为已完成；图片沿用旧记录的识别状态。
        let is_image = kind == "image";
        let ocr_text = if is_image { previous_ocr } else { String::new() };
        let ocr_done = if is_image { previous_ocr_done } else { 1 };
        // 先分配定长 BLOB，再直接写入已有缓冲区，避免 SQLite 绑定时复制整份截图。
        let size = payload
            .as_ref()
            .map(|p| rusqlite::blob::ZeroBlob(p.len() as u64));
        tx.execute(
            "INSERT INTO clips(kind, source, created_at, text, meta, thumbnail, payload, content_hash, byte_size, pinned, ocr_text, ocr_done)
                    VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![kind, source, created_at, text, meta, "", size, hash, byte_size, pinned, ocr_text, ocr_done],
        )
        .map_err(db_error)?;
        let new_id = tx.last_insert_rowid();
        if let Some(bytes) = payload {
            let mut blob = tx
                .blob_open("main", "clips", "payload", new_id, false)
                .map_err(db_error)?;
            blob.write_all(&bytes).map_err(|_| "保存剪贴板内容失败")?;
            blob.close().map_err(db_error)?;
        }
        evict(&tx, new_id, self.limits)?;
        tx.commit().map_err(db_error)
    }

    /// 返回全部记录的最新顺序和匹配状态。只对编号大于 after_id 的新增项返回正文预览。
    /// 记录正文不可变，且自增编号不会复用，因此重复刷新无需反复传输同样的长文本。
    pub fn list(&self, query: &str, after_id: i64) -> Result<Vec<Clip>, String> {
        self.records(query, false, after_id)
    }

    /// 仅在主动导出时读取完整正文；与原有 JSON 格式一致，图片只附预览，不包含原图。
    pub fn export(&self) -> Result<Vec<Clip>, String> {
        let mut records = self.records("", true, 0)?;
        for item in &mut records {
            if item.kind == "image" {
                item.thumbnail = self.thumbnail(item.id).unwrap_or_default();
            }
        }
        Ok(records)
    }

    /// 仅为面板当前能看到的图片生成小图。先复制原始字节并结束读取事务，再解码以免阻塞后台写入。
    pub fn thumbnail(&self, id: i64) -> Result<String, String> {
        self.image_data_url(id, 160, 128, true, "无法生成剪贴板缩略图")
    }

    /// 鼠标悬停时的大图预览：按最长边等比缩小到上限内，不放大原本较小的图片。
    pub fn preview(&self, id: i64) -> Result<String, String> {
        self.image_data_url(id, 960, 720, false, "无法生成剪贴板预览")
    }

    /// 读取原图并按上限缩放为 PNG 数据地址；原图仍保留在历史库中，供复制和导出使用。
    fn image_data_url(
        &self,
        id: i64,
        max_w: u32,
        max_h: u32,
        upscale: bool,
        failure: &str,
    ) -> Result<String, String> {
        let bytes: Vec<u8> = self
            .conn
            .query_row(
                "SELECT payload FROM clips WHERE kind='image' AND id=?1",
                [id],
                |row| row.get(0),
            )
            .map_err(db_error)?;
        let mut reader = image::ImageReader::new(Cursor::new(bytes))
            .with_guessed_format()
            .map_err(|_| "无法识别剪贴板图片")?;
        // 大尺寸图片仅限制预览解码的临时内存，历史和回写仍然保留原图。
        let mut limits = image::Limits::default();
        limits.max_alloc = Some(96 * 1024 * 1024);
        reader.limits(limits);
        let image = reader.decode().map_err(|_| "无法预览，仍可复制原图")?;
        let image = if upscale || image.width() > max_w || image.height() > max_h {
            image.thumbnail(max_w, max_h)
        } else {
            image
        };
        let mut preview = Cursor::new(Vec::new());
        image
            .write_to(&mut preview, image::ImageFormat::Png)
            .map_err(|_| failure.to_string())?;
        Ok(format!(
            "data:image/png;base64,{}",
            STANDARD.encode(preview.into_inner())
        ))
    }

    /// 按搜索词标注全文匹配结果，按用途决定是否截取正文预览。
    fn records(&self, query: &str, full: bool, after_id: i64) -> Result<Vec<Clip>, String> {
        let mut stmt = self.conn.prepare(
            "SELECT id,kind,source,created_at,pinned,CASE WHEN ?2 THEN text WHEN id<=?3 THEN '' ELSE substr(text,1,1024) END,meta,
                    CASE WHEN byte_size>0 THEN byte_size ELSE octet_length(text) + coalesce(length(payload),0) END,
                    CASE WHEN ?1 = '' THEN 1 ELSE instr(lower(text || char(10) || ocr_text), lower(?1)) > 0 END,
                    ocr_text, ocr_done
             FROM clips ORDER BY pinned DESC, id DESC"
        ).map_err(db_error)?;
        let rows = stmt
            .query_map(params![query.trim(), full, after_id], |row| {
                Ok(Clip {
                    id: row.get(0)?,
                    kind: row.get(1)?,
                    source: row.get(2)?,
                    created_at: row.get(3)?,
                    pinned: row.get(4)?,
                    text: row.get(5)?,
                    meta: row.get(6)?,
                    thumbnail: String::new(),
                    bytes: row.get(7)?,
                    matched: row.get(8)?,
                    ocr: row.get(9)?,
                    ocr_done: row.get(10)?,
                })
            })
            .map_err(db_error)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(db_error)
    }

    /// 根据记录编号读取完整内容，已经被淘汰的记录不能再触发剪贴板写入。
    pub fn get(&self, id: i64) -> Result<Content, String> {
        self.conn
            .query_row(
                "SELECT kind,text,payload FROM clips WHERE id=?1",
                [id],
                |row| {
                    Ok(match row.get::<_, String>(0)?.as_str() {
                        "image" => Content::Image(row.get(2)?),
                        "file" => Content::Files(
                            serde_json::from_slice(&row.get::<_, Vec<u8>>(2)?)
                                .map_err(|_| rusqlite::Error::InvalidQuery)?,
                        ),
                        _ => Content::Text(row.get(1)?),
                    })
                },
            )
            .map_err(db_error)
    }

    /// 读取记录已保存的文字识别结果与完成标记，不加载原图。
    pub fn ocr_state(&self, id: i64) -> Result<(String, bool), String> {
        self.conn
            .query_row(
                "SELECT ocr_text, ocr_done FROM clips WHERE id=?1",
                [id],
                |row| Ok((row.get(0)?, row.get::<_, i64>(1)? != 0)),
            )
            .map_err(db_error)
    }

    /// 保存图片的文字识别结果；无文字时保存空串并同样标记完成，失败时不会调用此方法。
    pub fn set_ocr(&self, id: i64, text: &str) -> Result<(), String> {
        match self
            .conn
            .execute(
                "UPDATE clips SET ocr_text=?1, ocr_done=1 WHERE id=?2 AND kind='image'",
                params![text, id],
            )
            .map_err(db_error)?
        {
            0 => Err("记录已不存在，请刷新历史".into()),
            _ => Ok(()),
        }
    }

    /// 按记录编号设置目标固定状态，避免重发同一请求时重复翻转。
    pub fn pin(&self, id: i64, pinned: bool) -> Result<(), String> {
        match self
            .conn
            .execute(
                "UPDATE clips SET pinned=?1 WHERE id=?2",
                params![pinned, id],
            )
            .map_err(db_error)?
        {
            0 => Err("记录已不存在，请刷新历史".into()),
            _ => Ok(()),
        }
    }

    /// 一次事务仅删除用户确认的编号。清理未固定项时再核对固定状态，保留并发新增的内容。
    pub fn remove(&mut self, ids: &[i64], unpinned_only: bool) -> Result<usize, String> {
        let tx = self.conn.transaction().map_err(db_error)?;
        let mut changed = 0;
        {
            let mut stmt = tx
                .prepare("DELETE FROM clips WHERE id=?1 AND (?2=0 OR pinned=0)")
                .map_err(db_error)?;
            for id in ids {
                changed += stmt.execute(params![id, unpinned_only]).map_err(db_error)?;
            }
        }
        tx.commit().map_err(db_error)?;
        Ok(changed)
    }
}

/// 旧版本地库迁移：补列、回填哈希与字节数，并清掉历史上已存在的重复内容（保留最新/固定的一条）。
fn migrate(conn: &mut Connection) -> Result<(), String> {
    let columns: Vec<String> = {
        let mut stmt = conn.prepare("PRAGMA table_info(clips)").map_err(db_error)?;
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(1))
            .map_err(db_error)?;
        rows.collect::<Result<_, _>>().map_err(db_error)?
    };
    if !columns.iter().any(|name| name == "content_hash") {
        conn.execute("ALTER TABLE clips ADD COLUMN content_hash TEXT", [])
            .map_err(db_error)?;
    }
    if !columns.iter().any(|name| name == "byte_size") {
        conn.execute(
            "ALTER TABLE clips ADD COLUMN byte_size INTEGER NOT NULL DEFAULT 0",
            [],
        )
        .map_err(db_error)?;
    }
    let mut added_ocr = false;
    if !columns.iter().any(|name| name == "ocr_text") {
        conn.execute(
            "ALTER TABLE clips ADD COLUMN ocr_text TEXT NOT NULL DEFAULT ''",
            [],
        )
        .map_err(db_error)?;
        added_ocr = true;
    }
    if !columns.iter().any(|name| name == "ocr_done") {
        conn.execute(
            "ALTER TABLE clips ADD COLUMN ocr_done INTEGER NOT NULL DEFAULT 0",
            [],
        )
        .map_err(db_error)?;
        added_ocr = true;
    }
    if added_ocr {
        // 旧库里的文本、链接与文件无需识别；历史图片等待前端打开时自动补做 OCR。
        conn.execute("UPDATE clips SET ocr_done=1 WHERE kind<>'image'", [])
            .map_err(db_error)?;
    }
    let pending: Vec<(i64, String, String, Option<Vec<u8>>)> = {
        let mut stmt = conn
            .prepare(
                "SELECT id,kind,text,payload FROM clips
                 WHERE content_hash IS NULL OR byte_size=0",
            )
            .map_err(db_error)?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get::<_, Option<Vec<u8>>>(3)?,
                ))
            })
            .map_err(db_error)?;
        rows.collect::<Result<_, _>>().map_err(db_error)?
    };
    if pending.is_empty() {
        return Ok(());
    }
    let tx = conn.transaction().map_err(db_error)?;
    for (id, kind, text, payload) in &pending {
        let byte_size = text.len() as i64 + payload.as_ref().map_or(0, |p| p.len() as i64);
        tx.execute(
            "UPDATE clips SET content_hash=?1, byte_size=?2 WHERE id=?3",
            params![content_hash(kind, text, payload.as_deref()), byte_size, id],
        )
        .map_err(db_error)?;
    }
    // 同一哈希只保留固定优先、编号最大的一条，其余视为历史重复直接清掉。
    let ranked: Vec<(i64, String)> = {
        let mut stmt = tx
            .prepare(
                "SELECT id, content_hash FROM clips WHERE content_hash IS NOT NULL
                 ORDER BY pinned DESC, id DESC",
            )
            .map_err(db_error)?;
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(db_error)?;
        rows.collect::<Result<_, _>>().map_err(db_error)?
    };
    let mut seen = std::collections::HashSet::new();
    for (id, hash) in ranked {
        if !seen.insert(hash) {
            tx.execute("DELETE FROM clips WHERE id=?1", [id])
                .map_err(db_error)?;
        }
    }
    tx.commit().map_err(db_error)
}

/// 插入后同时执行条数与总字节上限：先淘汰最旧的未固定项，
/// 未固定项不够时再淘汰最旧的固定项；本次新记录永不淘汰。全部在调用方事务内完成。
fn evict(tx: &rusqlite::Transaction, keep_id: i64, limits: Limits) -> Result<(), String> {
    loop {
        let (count, bytes): (i64, i64) = tx
            .query_row(
                "SELECT count(*), coalesce(sum(byte_size),0) FROM clips",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(db_error)?;
        if count <= limits.max_items && bytes <= limits.max_total_bytes {
            return Ok(());
        }
        let victim: Option<i64> = tx
            .query_row(
                "SELECT id FROM clips WHERE id<>?1 ORDER BY pinned ASC, id ASC LIMIT 1",
                [keep_id],
                |row| row.get(0),
            )
            .map(Some)
            .or_else(|error| match error {
                rusqlite::Error::QueryReturnedNoRows => Ok(None),
                other => Err(db_error(other)),
            })?;
        match victim {
            Some(id) => {
                tx.execute("DELETE FROM clips WHERE id=?1", [id])
                    .map_err(db_error)?;
            }
            // 只剩新记录本身时必然已满足上限（单条上限小于总上限），直接结束避免死循环。
            None => return Ok(()),
        }
    }
}

/// 将 SQLite 错误转换成可展示的提示，不向界面或日志泄露复制内容。
fn db_error(error: rusqlite::Error) -> String {
    match error {
        rusqlite::Error::QueryReturnedNoRows => "这条记录已被删除或淘汰".into(),
        _ => "剪贴板历史读写失败，请检查本机存储空间和目录权限".into(),
    }
}

#[cfg(test)]
#[path = "history_tests.rs"]
mod tests;
