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
    db.0.execute_batch(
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
