use super::*;

/// 插入超过上限的内容后，最旧的未固定项应消失，重开数据库仍保留精确的 100 条。
#[test]
fn recent_hundred_survive_restart() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.db");
    let mut db = History::open(&path).unwrap();
    assert!(db.list("", 0).unwrap().is_empty());
    db.insert("访达", Content::Text("固定".into())).unwrap();
    db.pin(1, true).unwrap();
    for i in 1..=101 {
        db.insert("应用", Content::Text(format!("行{i}"))).unwrap();
    }
    drop(db);
    let db = History::open(&path).unwrap();
    let rows = db.list("", 0).unwrap();
    assert_eq!(rows.len(), 100);
    assert!(rows[0].pinned);
    assert_eq!(rows[0].text, "固定");
    assert_eq!(rows[1].text, "行101");
    assert_eq!(rows.last().unwrap().text, "行3");
    assert!(db.get(2).is_err());
}

/// 满额且全部固定时也不能突破上限，最新一次复制仍可找回。
#[test]
fn pinned_limit() {
    let mut db = History::open(Path::new(":memory:")).unwrap();
    for id in 1..=100 {
        db.insert("应用", Content::Text(id.to_string())).unwrap();
        db.pin(id, true).unwrap();
    }
    db.insert("应用", Content::Text("新".into())).unwrap();
    assert_eq!(db.list("", 0).unwrap().len(), 100);
    assert!(db.get(1).is_err());
    assert_eq!(db.get(101).unwrap(), Content::Text("新".into()));
}

/// 只清理确认时选中的记录，保留固定项及对话框弹出后才收到的复制内容。
#[test]
fn clear_by_id_and_restore_files() {
    let mut db = History::open(Path::new(":memory:")).unwrap();
    let files = Content::Files(vec!["/a/一.txt".into(), "/b/二".into()]);
    db.insert("Finder", files.clone()).unwrap();
    db.pin(1, true).unwrap();
    db.insert("网页", Content::Text("https://example.com/a".into()))
        .unwrap();
    assert_eq!(db.list("", 0).unwrap()[1].kind, "link");
    db.insert("应用", Content::Text("新".into())).unwrap();
    db.remove(&[1, 2], true).unwrap();
    assert_eq!(db.get(1).unwrap(), files);
    assert!(db.get(2).is_err());
    assert_eq!(db.list("", 0).unwrap().len(), 2);
    db.remove(&[1, 3], false).unwrap();
    assert!(db.list("", 0).unwrap().is_empty());
}

/// 列表仅传预览，搜索和回写仍使用完整文本及原图。
#[test]
fn previews_preserve_originals() {
    let mut db = History::open(Path::new(":memory:")).unwrap();
    let text = Content::Text(format!("  {}End\n", "剪".repeat(8000)));
    db.insert("终端", text.clone()).unwrap();
    let image = Content::Image(include_bytes!("../../assets/icon-256.png").to_vec());
    db.insert("预览", image.clone()).unwrap();
    let rows = db.list("end", 0).unwrap();
    assert!(!rows[0].matched);
    assert!(rows[0].thumbnail.is_empty());
    assert!(db.thumbnail(2).unwrap().starts_with("data:image/png"));
    assert!(db.thumbnail(1).is_err());
    // 悬停大图预览只返回缩放后的数据地址，文本记录同样拒绝。
    let preview = db.preview(2).unwrap();
    assert!(preview.starts_with("data:image/png"));
    assert!(preview.len() > db.thumbnail(2).unwrap().len());
    assert!(db.preview(1).is_err());
    assert_eq!(db.get(2).unwrap(), image);
    assert!(rows[1].matched && rows[1].text.chars().count() < 8000);
    assert_eq!(db.get(1).unwrap(), text);
    assert_eq!(db.get(2).unwrap(), image);
}

/// 用户主动导出时，历史中的长文本不能被界面的预览长度截断。
#[test]
fn complete_export() {
    let mut db = History::open(Path::new(":memory:")).unwrap();
    let original = "内容".repeat(2000);
    db.insert("终端", Content::Text(original.clone())).unwrap();
    assert_eq!(
        db.export().unwrap()[0].text.chars().count(),
        original.chars().count()
    );
}

/// 模拟删除旧记录失败，验证新记录写入和批量清理不会留下部分提交的结果。
#[test]
fn rollback_on_failed_eviction_or_batch_delete() {
    let mut db = History::open(Path::new(":memory:")).unwrap();
    for i in 1..=100 {
        db.insert("应用", Content::Text(i.to_string())).unwrap();
    }
    db.conn
        .execute_batch(
            "CREATE TEMP TRIGGER reject_oldest BEFORE DELETE ON clips WHEN OLD.id=1
         BEGIN SELECT RAISE(ABORT, 'test failure'); END;",
        )
        .unwrap();
    assert!(db.insert("应用", Content::Text("超限".into())).is_err());
    assert_eq!(db.list("", 0).unwrap().len(), 100);
    assert!(db.get(101).is_err());
    assert!(db.remove(&[2, 1], false).is_err());
    assert_eq!(db.get(2).unwrap(), Content::Text("2".into()));
}

/// 模拟常驻端与面板端各用一个连接，验证重开面板、跨进程固定及清理后不会复活旧记录。
#[test]
fn two_connections_share_latest_history() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("history.sqlite3");
    let mut resident = History::open(&path).unwrap();
    let mut panel = History::open(&path).unwrap();
    resident
        .insert("测试", Content::Text("后台".into()))
        .unwrap();
    panel.pin(1, true).unwrap();
    for i in 0..300 {
        resident
            .insert("测试", Content::Text(i.to_string()))
            .unwrap();
    }
    assert_eq!(panel.list("", 0).unwrap().len(), 100);
    assert_eq!(panel.list("后台", 0).unwrap()[0].text, "后台");
    panel.remove(&[1], false).unwrap();
    drop(panel);
    assert!(resident.get(1).is_err());
    assert_eq!(History::open(&path).unwrap().list("", 0).unwrap().len(), 99);
}

/// 已返回过的记录可以省略正文，固定和全文匹配仍实时更新，新记录附上完整预览。
#[test]
fn preview_delta_keeps_flags_and_full_text_search() {
    let mut db = History::open(Path::new(":memory:")).unwrap();
    db.insert("应用", Content::Text(format!("{}末尾", "文".repeat(2048))))
        .unwrap();
    db.pin(1, true).unwrap();
    db.insert("应用", Content::Text("刚复制".into())).unwrap();
    let rows = db.list("末尾", 1).unwrap();
    assert!(rows[0].pinned && rows[0].matched && rows[0].text.is_empty());
    assert_eq!(rows[1].text, "刚复制");
    assert_eq!(db.list("", 0).unwrap()[0].text.chars().count(), 1024);
}

/// 历史目录不可用时返回可展示的错误；损坏的图片不应挤掉任何已有历史。
#[test]
fn unavailable_storage_and_invalid_image() {
    let dir = tempfile::tempdir().unwrap();
    assert!(History::open(dir.path()).is_err());
    let mut db = History::open(Path::new(":memory:")).unwrap();
    db.insert("测试", Content::Text("先前的记录".into()))
        .unwrap();
    assert!(db.insert("测试", Content::Image(vec![0; 512])).is_err());
    assert_eq!(db.list("", 0).unwrap().len(), 1);
    assert_eq!(db.get(1).unwrap(), Content::Text("先前的记录".into()));
}

/// 重复复制同一内容只保留一条并置顶，固定状态不丢失，来源更新为本次复制。
#[test]
fn duplicate_copy_moves_to_top_and_keeps_pin() {
    let mut db = History::open(Path::new(":memory:")).unwrap();
    db.insert("应用", Content::Text("重复".into())).unwrap();
    db.pin(1, true).unwrap();
    db.insert("应用", Content::Text("别的".into())).unwrap();
    db.insert("浏览器", Content::Text("重复".into())).unwrap();
    let rows = db.list("", 0).unwrap();
    assert_eq!(rows.len(), 2);
    // 固定项排在最前，且是重新置顶后的新记录，来源已更新。
    assert_eq!(rows[0].text, "重复");
    assert!(rows[0].pinned);
    assert_eq!(rows[0].source, "浏览器");
    assert!(rows[0].id > 2);
    assert_eq!(rows[1].text, "别的");
    // 未固定的重复复制同样只置顶不新增。
    db.insert("应用", Content::Text("别的".into())).unwrap();
    let rows = db.list("", 0).unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[1].text, "别的");
    assert!(rows[1].id > rows[0].id);
}

/// 相同图片字节去重；文本与文件路径即使字面相同也是不同记录。
#[test]
fn duplicate_image_and_kind_separation() {
    let mut db = History::open(Path::new(":memory:")).unwrap();
    let image = Content::Image(include_bytes!("../../assets/icon-256.png").to_vec());
    db.insert("预览", image.clone()).unwrap();
    db.insert("应用", Content::Text("中间".into())).unwrap();
    db.insert("截图", image).unwrap();
    assert_eq!(db.list("", 0).unwrap().len(), 2);
    db.insert("访达", Content::Files(vec!["/a/一.txt".into()]))
        .unwrap();
    db.insert("应用", Content::Text("/a/一.txt".into()))
        .unwrap();
    assert_eq!(db.list("", 0).unwrap().len(), 4);
}

/// 单条超过上限时拒绝入库且不影响已有历史；恰好等于上限可以保存。
#[test]
fn per_item_byte_cap() {
    let limits = Limits {
        max_items: 100,
        max_item_bytes: 10,
        max_total_bytes: 1024,
    };
    let mut db = History::open_with_limits(Path::new(":memory:"), limits).unwrap();
    db.insert("应用", Content::Text("1234567890".into()))
        .unwrap();
    let error = db
        .insert("应用", Content::Text("12345678901".into()))
        .unwrap_err();
    assert!(error.contains("单条上限"), "{error}");
    assert_eq!(db.list("", 0).unwrap().len(), 1);
}

/// 总字节超限时先淘汰最旧的未固定项，固定项最后才动，新记录始终保留。
#[test]
fn total_byte_cap_evicts_oldest_unpinned_first() {
    let limits = Limits {
        max_items: 100,
        max_item_bytes: 100,
        max_total_bytes: 25,
    };
    let mut db = History::open_with_limits(Path::new(":memory:"), limits).unwrap();
    db.insert("应用", Content::Text("固定固定".into())).unwrap(); // 12 字节
    db.pin(1, true).unwrap();
    db.insert("应用", Content::Text("a".repeat(10))).unwrap();
    db.insert("应用", Content::Text("b".repeat(10))).unwrap();
    // 总量 32 > 25：淘汰最旧未固定的 a，固定项与新记录保留。
    let rows = db.list("", 0).unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].text, "固定固定");
    assert_eq!(rows[1].text, "b".repeat(10));
    assert!(db.stats().unwrap().bytes <= 25);
    // 写入一条较大的新记录，把未固定项挤完后才会淘汰固定项。
    db.insert("应用", Content::Text("e".repeat(14))).unwrap();
    let rows = db.list("", 0).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].text, "e".repeat(14));
}

/// 旧版数据库（无哈希/字节列、含重复记录）打开时自动迁移并去重，不丢固定记录。
#[test]
fn legacy_database_migrates_and_dedupes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("legacy.sqlite3");
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE clips (
               id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
               source TEXT NOT NULL, created_at INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
               text TEXT NOT NULL, meta TEXT NOT NULL, thumbnail TEXT NOT NULL, payload BLOB
             );
             INSERT INTO clips(kind,source,created_at,pinned,text,meta,thumbnail)
               VALUES('text','旧应用',1,1,'重复内容','4 字符','');
             INSERT INTO clips(kind,source,created_at,pinned,text,meta,thumbnail)
               VALUES('text','旧应用',2,0,'重复内容','4 字符','');
             INSERT INTO clips(kind,source,created_at,pinned,text,meta,thumbnail)
               VALUES('text','旧应用',3,0,'另一条','3 字符','');",
        )
        .unwrap();
    }
    let mut db = History::open(&path).unwrap();
    let rows = db.list("", 0).unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().any(|row| row.text == "重复内容" && row.pinned));
    assert!(db.stats().unwrap().bytes > 0);
    // 迁移后再次复制相同内容走正常去重路径，不再新增。
    db.insert("新应用", Content::Text("重复内容".into()))
        .unwrap();
    assert_eq!(db.list("", 0).unwrap().len(), 2);
}

/// 图片 OCR 结果写入后随列表返回、支持搜索，并在重复复制同一图片时保留。
#[test]
fn ocr_results_are_stored_searched_and_kept_on_duplicate() {
    let mut db = History::open(Path::new(":memory:")).unwrap();
    let image = Content::Image(include_bytes!("../../assets/icon-256.png").to_vec());
    db.insert("截图", image.clone()).unwrap();
    db.insert("终端", Content::Text("普通文本".into())).unwrap();
    let rows = db.list("", 0).unwrap();
    let image_row = rows.iter().find(|row| row.kind == "image").unwrap();
    assert!(!image_row.ocr_done && image_row.ocr.is_empty());
    assert!(rows.iter().find(|row| row.kind == "text").unwrap().ocr_done);
    let image_id = image_row.id;
    // 未识别前搜索不到 OCR 文字。
    assert!(!db
        .list("发票", 0)
        .unwrap()
        .iter()
        .any(|row| row.id == image_id && row.matched));
    db.set_ocr(image_id, "发票号码 12345\n金额 99.00").unwrap();
    let row = db
        .list("发票", 0)
        .unwrap()
        .into_iter()
        .find(|row| row.id == image_id)
        .unwrap();
    assert!(row.matched && row.ocr_done);
    assert!(row.ocr.contains("12345"));
    let (text, done) = db.ocr_state(image_id).unwrap();
    assert!(done && text.contains("金额"));
    // 重复复制同一张图片：旧记录被新编号替换，但 OCR 结果和完成状态保留。
    db.insert("截图", image).unwrap();
    let rows = db.list("", 0).unwrap();
    let moved = rows.iter().find(|row| row.kind == "image").unwrap();
    assert_ne!(moved.id, image_id);
    assert!(moved.ocr_done && moved.ocr.contains("12345"));
    assert!(db.ocr_state(image_id).is_err());
    assert!(!rows.iter().any(|row| row.kind == "image" && row.id != moved.id));
    // 非图片记录拒绝写入 OCR。
    let text_id = rows.iter().find(|row| row.kind == "text").unwrap().id;
    assert!(db.set_ocr(text_id, "不应写入").is_err());
    // 空结果也标记完成，避免自动队列反复识别。
    db.set_ocr(moved.id, "").unwrap();
    let (text, done) = db.ocr_state(moved.id).unwrap();
    assert!(done && text.is_empty());
    assert!(!db.list("发票", 0).unwrap()[0].matched);
}

/// 旧库缺少 OCR 列时自动补齐：文本记录直接完成，历史图片保持待识别。
#[test]
fn legacy_database_adds_ocr_columns() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("legacy-ocr.sqlite3");
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE clips (
               id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
               source TEXT NOT NULL, created_at INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
               text TEXT NOT NULL, meta TEXT NOT NULL, thumbnail TEXT NOT NULL, payload BLOB,
               content_hash TEXT, byte_size INTEGER NOT NULL DEFAULT 0
             );
             INSERT INTO clips(kind,source,created_at,pinned,text,meta,thumbnail)
               VALUES('text','旧应用',1,0,'旧文本','3 字符','');
             INSERT INTO clips(kind,source,created_at,pinned,text,meta,thumbnail,payload)
               VALUES('image','旧截图',2,0,'1 KB','1 × 1 像素','',X'00');",
        )
        .unwrap();
    }
    let db = History::open(&path).unwrap();
    let rows = db.list("", 0).unwrap();
    let text = rows.iter().find(|row| row.kind == "text").unwrap();
    let image = rows.iter().find(|row| row.kind == "image").unwrap();
    assert!(text.ocr_done && text.ocr.is_empty());
    assert!(!image.ocr_done && image.ocr.is_empty());
    db.set_ocr(image.id, "旧截图文字").unwrap();
    assert!(db
        .list("旧截图文字", 0)
        .unwrap()
        .iter()
        .any(|row| row.id == image.id && row.matched));
}
