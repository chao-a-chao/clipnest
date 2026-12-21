// 此模块只处理本地历史。系统剪贴板和窗口事件由各平台适配层负责。
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection};
use serde::Serialize;
use std::{
    io::{Cursor, Write},
    path::Path,
    time::SystemTime,
};

pub const LIMIT: i64 = 100;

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
}

pub struct History(Connection);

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
        let conn = Connection::open(path).map_err(db_error)?;
        // 采集与面板分用连接。限制页缓存，避免遍历大图片后继续常驻大量数据库页。
        conn.execute_batch(
            "PRAGMA cache_size = -512;
             PRAGMA secure_delete = ON;
             PRAGMA auto_vacuum = FULL;
             CREATE TABLE IF NOT EXISTS clips (
               id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
               source TEXT NOT NULL, created_at INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
               text TEXT NOT NULL, meta TEXT NOT NULL, thumbnail TEXT NOT NULL, payload BLOB
             );",
        )
        .map_err(db_error)?;
        Ok(Self(conn))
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
        let tx = self.0.transaction().map_err(db_error)?;
        // 先分配定长 BLOB，再直接写入已有缓冲区，避免 SQLite 绑定时复制整份截图。
        let size = payload
            .as_ref()
            .map(|p| rusqlite::blob::ZeroBlob(p.len() as u64));
        tx.execute(
            "INSERT INTO clips(kind, source, created_at, text, meta, thumbnail, payload)
                    VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![kind, source, created_at, text, meta, "", size],
        )
        .map_err(db_error)?;
        if let Some(bytes) = payload {
            let mut blob = tx
                .blob_open("main", "clips", "payload", tx.last_insert_rowid(), false)
                .map_err(db_error)?;
            blob.write_all(&bytes).map_err(|_| "保存剪贴板内容失败")?;
            blob.close().map_err(db_error)?;
        }
        // 新记录始终保留，旧记录按固定优先、时间倒序保留 99 条。
        // 只有原来 100 条全被固定时才淘汰最早的固定项。插入和淘汰必须同时提交。
        tx.execute(
            "DELETE FROM clips WHERE id IN (
               SELECT id FROM clips WHERE id <> ?1 ORDER BY pinned DESC, id DESC LIMIT -1 OFFSET ?2
             )",
            params![tx.last_insert_rowid(), LIMIT - 1],
        )
        .map_err(db_error)?;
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
        let bytes: Vec<u8> = self
            .0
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
        let mut preview = Cursor::new(Vec::new());
        image
            .thumbnail(160, 128)
            .write_to(&mut preview, image::ImageFormat::Png)
            .map_err(|_| "无法生成剪贴板缩略图")?;
        Ok(format!(
            "data:image/png;base64,{}",
            STANDARD.encode(preview.into_inner())
        ))
    }

    /// 按搜索词标注全文匹配结果，按用途决定是否截取正文预览。
    fn records(&self, query: &str, full: bool, after_id: i64) -> Result<Vec<Clip>, String> {
        let mut stmt = self.0.prepare(
            "SELECT id,kind,source,created_at,pinned,CASE WHEN ?2 THEN text WHEN id<=?3 THEN '' ELSE substr(text,1,1024) END,meta,
                    octet_length(text) + coalesce(length(payload),0),
                    CASE WHEN ?1 = '' THEN 1 ELSE instr(lower(text), lower(?1)) > 0 END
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
                })
            })
            .map_err(db_error)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(db_error)
    }

    /// 根据记录编号读取完整内容，已经被淘汰的记录不能再触发剪贴板写入。
    pub fn get(&self, id: i64) -> Result<Content, String> {
        self.0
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

    /// 按记录编号设置目标固定状态，避免重发同一请求时重复翻转。
    pub fn pin(&self, id: i64, pinned: bool) -> Result<(), String> {
        match self
            .0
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
        let tx = self.0.transaction().map_err(db_error)?;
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
