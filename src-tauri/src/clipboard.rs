// 面板独立连接本机历史库。关闭面板释放查询结果和图片解码内存，不影响常驻端写入。
use crate::{
    history::{Clip, Content, History},
    platform, SystemClipboard,
};
use serde::Serialize;
use std::sync::Mutex;
use tauri::State;

pub struct Clipboard {
    db: Mutex<Result<History, String>>,
    notice: Mutex<Option<String>>,
}

#[derive(Serialize)]
pub struct Snapshot {
    items: Vec<Clip>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    retained: Vec<(i64, bool, bool, String, bool)>,
    notice: Option<String>,
}

impl Clipboard {
    /// 对同一连接串行执行读写。数据库不可用时返回原始中文提示，不阻止其他工具启动。
    fn use_db<T>(&self, f: impl FnOnce(&mut History) -> Result<T, String>) -> Result<T, String> {
        let mut db = self.db.lock().map_err(|_| "剪贴板历史暂不可用")?;
        f(db.as_mut().map_err(|error| error.clone())?)
    }

    /// 面板打开时建立单独连接，监听状态由常驻进程经控制管道通知。
    pub fn new() -> Self {
        Self {
            db: Mutex::new(History::local()),
            notice: Mutex::new(None),
        }
    }

    /// 历史条数/字节汇总与容量限制，供脱敏诊断报告使用。
    pub fn stats(&self) -> Result<(crate::history::HistoryStats, crate::history::Limits), String> {
        self.use_db(|db| Ok((db.stats()?, db.limits())))
    }

    /// 更新监听提示，首次加载和后续刷新都可读取最近一次状态。
    pub fn update_notice(&self, notice: Option<String>) {
        *self.notice.lock().unwrap() = notice;
    }
}

/// 仅当图片滚进可见区域时生成预览，原图不经过网页通道。
#[tauri::command]
pub async fn clipboard_thumbnail(state: State<'_, Clipboard>, id: i64) -> Result<String, String> {
    state.use_db(|db| db.thumbnail(id))
}

/// 鼠标悬停在图片卡片上时按需生成大图预览，仍只返回缩放后的数据地址，不回传原图。
#[tauri::command]
pub async fn clipboard_preview(state: State<'_, Clipboard>, id: i64) -> Result<String, String> {
    state.use_db(|db| db.preview(id))
}

/// 离线识别历史图片中的文字。已完成且未强制重试时直接返回缓存；
/// 先读取图片并释放数据库锁，再在后台线程执行 OCR，成功后写入历史供后续搜索与展示。
#[tauri::command]
pub async fn clipboard_ocr(
    state: State<'_, Clipboard>,
    id: i64,
    force: Option<bool>,
) -> Result<String, String> {
    if force != Some(true) {
        let (text, done) = state.use_db(|db| db.ocr_state(id))?;
        if done {
            return Ok(text);
        }
    }
    let content = state.use_db(|db| db.get(id))?;
    let Content::Image(bytes) = content else {
        return Err("仅支持识别图片中的文字".into());
    };
    let text = tauri::async_runtime::spawn_blocking(move || crate::platform_ocr::recognize(&bytes))
        .await
        .map_err(|_| "文字识别任务异常中止".to_string())??;
    state.use_db(|db| db.set_ocr(id, &text))?;
    Ok(text)
}

/// 按查询词和页面已知的最大编号返回最新状态。紧凑模式只传旧记录的编号、固定与匹配状态。
#[tauri::command]
pub async fn clipboard_list(
    state: State<'_, Clipboard>,
    query: String,
    after_id: Option<i64>,
    compact: Option<bool>,
) -> Result<Snapshot, String> {
    let after_id = after_id.unwrap_or_default();
    let mut items = state.use_db(|db| db.list(&query, after_id))?;
    let mut retained = Vec::new();
    if compact == Some(true) && after_id > 0 {
        items.retain(|item| {
            if item.id > after_id {
                return true;
            }
            retained.push((item.id, item.pinned, item.matched, item.ocr.clone(), item.ocr_done));
            false
        });
    }
    let notice = state.notice.lock().map_err(|_| "无法读取监听状态")?.clone();
    Ok(Snapshot {
        items,
        retained,
        notice,
    })
}

/// 将指定记录设为固定或未固定，回写成功后由页面拉取最新顺序。
#[tauri::command]
pub async fn clipboard_pin(
    state: State<'_, Clipboard>,
    id: i64,
    pinned: bool,
) -> Result<(), String> {
    state.use_db(|db| db.pin(id, pinned))
}

/// 按已确认的记录编号删除，清理未固定记录时只删除此刻仍未固定的项，返回删除数。
#[tauri::command]
pub async fn clipboard_remove(
    state: State<'_, Clipboard>,
    ids: Vec<i64>,
    unpinned_only: bool,
) -> Result<usize, String> {
    state.use_db(|db| db.remove(&ids, unpinned_only))
}

/// 从数据库读取完整记录再写到系统剪贴板，网页不必接触原图或解析文件路径。
#[tauri::command]
pub async fn clipboard_copy(state: State<'_, Clipboard>, id: i64) -> Result<(), String> {
    let content = state.use_db(|db| db.get(id))?;
    platform::Clipboard::write(content, crate::WriteMode::Replay)
}

/// 给密码工具主动复制的内容写入隐藏标记，避免新监听器保存密码和动态码。
#[tauri::command]
pub fn copy_private(text: String) -> Result<(), String> {
    platform::Clipboard::write(Content::Text(text), crate::WriteMode::Private)
}

/// 由用户选择导出文件，把完整文本历史和图片缩略图直接写入本机，取消选择不写入。
#[tauri::command]
pub async fn export_local(
    app: tauri::AppHandle,
    state: State<'_, Clipboard>,
    mut data: serde_json::Value,
) -> Result<bool, String> {
    let _job = crate::panel::begin_job(app)?;
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_file_name("clipnest-local-data.json")
        .save_file()
        .await
    else {
        return Ok(false);
    };
    let items = state.use_db(|db| db.export())?;
    data.as_object_mut().ok_or("本地数据格式无效")?.insert(
        "clipboardItems".into(),
        serde_json::to_value(items).map_err(|_| "无法导出历史")?,
    );
    let bytes = serde_json::to_vec_pretty(&data).map_err(|_| "无法导出本地数据")?;
    file.write(&bytes).await.map_err(|_| "无法写入导出文件")?;
    Ok(true)
}
