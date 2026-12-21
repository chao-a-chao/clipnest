#!/usr/bin/env python3
"""仅在隔离副本运行 macOS 长测。默认面板常开一小时，前后另测常驻、关窗和重开。"""
import argparse
import ctypes
import hashlib
import json
import os
import platform
import shutil
import sqlite3
import subprocess
import tempfile
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ROLES = {"WebContent", "Networking", "GPU"}
BINARY = "clipnest_soak"


def substitute(file, pairs):
    """逐段核对待替换代码，只对临时副本加测试探针。源码不符直接停止。"""
    code = file.read_text()
    for old, new in pairs:
        if old not in code:
            raise RuntimeError(f"找不到预期的测试插入点 {file.name} {old[:32]}")
        code = code.replace(old, new)
    file.write_text(code)


def build(work, out):
    """编译独立标识、禁激活、非交互的测试实例，并返回临时目录中的程序和写入工具。"""
    subprocess.run(["node", "scripts/build.mjs"], cwd=ROOT, check=True)
    src = ROOT / "src-tauri"
    repo = work / "src-tauri"
    repo.mkdir()
    for name in ["src", "icons"]:
        shutil.copytree(src/name, repo/name)
    for name in ["build.rs", "Cargo.lock", "Cargo.toml", "tauri.conf.json"]:
        shutil.copyfile(src/name, repo/name)
    shutil.copyfile(ROOT/"version.json", work/"version.json")
    (work/"assets").symlink_to(ROOT/"assets")
    assets = work/"build/desktop"
    shutil.copytree(ROOT/"build/desktop", assets)
    identifier = "app.clipnest.soak." + uuid.uuid4().hex
    for name in ["Cargo.lock", "Cargo.toml"]:
        substitute(repo/name, [('name = "clipnest"', f'name = "{BINARY}"')])
    substitute(repo/"tauri.conf.json", [("app.clipnest.mac", identifier), ('"ClipNest"', '"ClipNestSoak"')])
    mac = repo/"src/macos.rs"
    source = mac.read_text()
    start = source.index("let source = NSWorkspace::")
    end = source.index("Some(Ok(Some((source, content))))", start)
    mac.write_text(source[:start]+'let source = String::from("虚构来源");\n                        '+source[end:])
    substitute(mac, [
        ("NSPasteboard::generalPasteboard()", "fixture_board()"),
        ("window.setFrameAutosaveName(ns_string!(\"ClipNestMainWindow\"));",
         "window.setAlphaValue(0.0); window.setIgnoresMouseEvents(true);"),
        ("NSWindow, NSWorkspace", "NSWindow"),
        ("ns_string, NSAppleEventManager", "NSAppleEventManager"),
    ])
    with mac.open("a") as f:
        f.write('''
/// 测试中只允许用本次实验分配的命名剪贴板，不允许回退到通用板。
fn fixture_board() -> objc2::rc::Retained<NSPasteboard> {
    let name=std::env::var("CLIPNEST_SOAK_BOARD").unwrap();
    assert!(name.starts_with("app.clipnest.soak."));
    NSPasteboard::pasteboardWithName(&objc2_foundation::NSString::from_str(&name))
}
''')
    # 不创建可点击的托盘图标、不注册热键，启动仅接受脚本通过匿名管道送入的信号。
    tray = repo/"src/tray.rs"
    code = tray.read_text()
    a, b = code.index("            let item = NSStatusBar"), code.index("        /// 处理用户从访达")
    tray.write_text(code[:a]+'''            let host=self.ivars().host.clone();
            host.listen::<platform::Clipboard>().unwrap();
            std::thread::spawn(move || {
                use std::io::BufRead;
                for line in std::io::stdin().lock().lines().map_while(Result::ok) {
                    host.control(serde_json::from_str(&line).unwrap()).unwrap();
                }
                platform::quit();
            });
        }

'''+code[b:])
    substitute(tray, [("NSApplicationActivationPolicy::Accessory", "NSApplicationActivationPolicy::Prohibited")])
    panel = repo/"src/panel.rs"
    substitute(panel, [
        ("tauri::Builder::default()", "tauri::Builder::default().activate_ignoring_other_apps(false)"),
        ("tauri::ActivationPolicy::Accessory", "tauri::ActivationPolicy::Prohibited"),
        (".focused(false)", ".focused(false).incognito(true)"),
        ("let _ = window.unminimize();", ""),
        ("let _ = window.show();", """
                let ptr = window.ns_window().unwrap();
                let raw=unsafe{&*ptr.cast::<objc2_app_kit::NSWindow>()};
                raw.orderBack(None);
                eprintln!("WINDOW visible={} key={} opacity={}",raw.isVisible(),raw.isKeyWindow(),raw.alphaValue());
                assert!(!raw.isKeyWindow() && raw.alphaValue()==0.0);"""),
        ("let _ = window.set_focus();", ""),
        ('app.emit_to("main", "login-changed", get_login_item())', 'app.emit_to("main","soak-poll",())'),
        ("tauri::generate_handler![", "tauri::generate_handler![soak_probe,"),
    ])
    with panel.open("a") as f:
        f.write('''
/// 只接收测试页面的数字计数和可见标记，日志不含原文。
#[tauri::command]
fn soak_probe(app:AppHandle, values:Vec<u64>) {
    let window=app.get_webview_window("main").unwrap();
    eprintln!("PROBE {}",serde_json::json!({"pid":std::process::id(),"focused":window.is_focused().unwrap_or(false),"values":values}));
}
''')
    # 这里模拟前台刷新分支，保留并报告浏览器真实 hidden 状态。
    substitute(assets/"desktop.mjs", [("current === id && visible && !document.hidden", "current === id && visible")])
    with (assets/"desktop.mjs").open("a") as f:
        f.write('''
await window.__TAURI__.event.listen("soak-poll", () => window.measureSoak?.());
await navigate("clipboard");
window.measureSoak?.();
''')
    with (assets/"clipboard.js").open("a") as f:
        f.write('''
/** 上报计数、节点与缩略图缓存大小，便于区分 JS 活跃对象和系统内存趋势。 */
window.measureSoak = () => ClipNestNative.call('soakProbe', {values:[
  Number(document.hidden),CLIP_ITEMS.length,Math.max(0,...CLIP_ITEMS.map(i=>i.id)),
  document.querySelectorAll('.clip-card').length,document.getElementsByTagName('*').length,
  watchedImages.size,visibleImages.size,thumbnailCache.size,Number(clipLoading)
]});
''')
    for token in ["generalPasteboard", "window.set_focus()", "window.show()", "shortcut::init("]:
        if any(token in file.read_text() for file in (repo/"src").glob('*.rs') if file.name!='windows_tray.rs'):
            raise RuntimeError("隔离检查未通过 " + token)
    writer = work/"writer.swift"
    writer.write_text('''
import AppKit
let args = CommandLine.arguments
precondition(args[1].hasPrefix("app.clipnest.soak."))
let board = NSPasteboard(name: NSPasteboard.Name(args[1]))
if args.count == 2 { board.releaseGlobally(); exit(0) }
let image = try Data(contentsOf: URL(fileURLWithPath: args[2]))
let count = Int(args[3])!
let seconds = Double(args[4])!
let start = ProcessInfo.processInfo.systemUptime
for i in 0..<count {
    autoreleasepool {
        board.clearContents()
        if i % 10 == 9 { precondition(board.setData(image, forType:.png)) }
        else { precondition(board.setString("ClipNest fixture \\(i) " + String(repeating:"文",count:1600), forType:.string)) }
    }
    Thread.sleep(forTimeInterval:max(0.19, start + Double(i+1)*seconds/Double(count) - ProcessInfo.processInfo.systemUptime))
}
''')
    subprocess.run(["swiftc", str(writer), "-o", str(work/"writer")],check=True)
    target = platform.machine().replace("arm64", "aarch64") + "-apple-darwin"
    env = dict(os.environ, MACOSX_DEPLOYMENT_TARGET="13.0", CARGO_TARGET_DIR=str(src/"target"))
    subprocess.run(["cargo", "build", "--release", "--offline", "--locked", "--target", target],
                   cwd=repo, env=env, check=True)
    exe = work/BINARY
    shutil.copy2(src/"target"/target/"release"/BINARY, exe)
    (out/"binary.sha256").write_text(hashlib.sha256(exe.read_bytes()).hexdigest()+"  "+BINARY+"\n")
    return identifier, exe


def processes():
    """仅读取 PID、父 PID 和程序名，排除不属于本次启动的现有网页。"""
    web, panels = {}, {}
    for line in subprocess.check_output(["ps","-axo","pid=,ppid=,comm="],text=True).splitlines():
        pid,ppid,cmd=line.split(None,2)
        kind=cmd.split(".")[-1]
        if "com.apple.WebKit." in cmd and kind in ROLES:
            web[int(pid)]=kind
        if cmd.endswith("/"+BINARY):
            panels[int(pid)]=int(ppid)
    return web, panels


def memory(lib,pid):
    """记录 proc_pid_rusage 的物理占用、单核 CPU 累计时间和 ps 实际 RSS，分别计量。"""
    data=(ctypes.c_uint64*12)()
    if lib.proc_pid_rusage(pid,0,ctypes.byref(data)):
        raise RuntimeError(f"被追踪的进程 {pid} 已退出")
    rss,total=subprocess.check_output(["ps","-p",str(pid),"-o","rss=,time="],text=True).split()
    minutes,seconds=total.split(":")
    rss=int(rss)
    return dict(pid=pid,rss=round(rss/1024,3),footprint=round(data[9]/2**20,3),
                cpu_s=round(int(minutes)*60+float(seconds),3))


def run(work,out,quick):
    """同一常驻实例依次运行后台、面板开窗负载、空闲、反复开关和再次后台阶段。"""
    identifier,exe = build(work,out)
    home=work/"home"
    home.mkdir()
    db=home/"Library/Application Support"/identifier/"clipboard/history.sqlite3"
    env=dict(os.environ, HOME=str(home), CFFIXED_USER_HOME=str(home), CLIPNEST_SOAK_BOARD=identifier)
    lib=ctypes.CDLL("/usr/lib/libproc.dylib")
    log=(out/"probe.log").open("w")
    data=(out/"samples.jsonl").open("w")
    start=time.monotonic()
    host=subprocess.Popen([exe,"--background"],env=env,stdin=subprocess.PIPE,cwd=home,stderr=log,text=True)
    tracked={"host":host.pid}
    writer=None

    def send(action):
        """通过测试常驻实例独占的标准输入管道发送白名单动作。"""
        host.stdin.write(json.dumps(action)+"\n")
        host.stdin.flush()

    def sample(phase,block=0):
        """记录采样时刻及历史总数，空闲期间仅执行只读查询，不导出真实正文。"""
        if host.poll() is not None or not db.exists():
            raise RuntimeError("测试常驻端不可用")
        if 'panel' in tracked:
            send("Login")
        with sqlite3.connect(db.resolve().as_uri()+"?mode=ro",uri=True) as conn:
            stats=conn.execute("SELECT count(*),max(id),sum(kind='image') FROM clips").fetchone()
        conn.close()
        if stats[0]>100:
            raise RuntimeError("历史数量超限")
        entry=dict(t=round(time.monotonic()-start,3),utc=time.time(),phase=phase,block=block,db=stats,
                   **{k:memory(lib,pid) for k,pid in tracked.items()})
        print(json.dumps(entry),file=data,flush=True)

    def interval(phase,seconds,block=0,copies=0):
        """按单调时间分段取样，包含持续写入阶段和等长负载之间的空闲观测。"""
        nonlocal writer
        deadline=time.monotonic()+seconds
        if copies:
            writer=subprocess.Popen([work/"writer",identifier,ROOT/"assets/icon-1024.png",str(copies),str(seconds)],
                                    env=env,cwd=home,stderr=log)
        while time.monotonic()<deadline:
            time.sleep(max(0,min(10,deadline-time.monotonic())))
            sample(phase,block)
        if copies and writer.wait(timeout=20)!=0:
            raise RuntimeError("虚构数据写入失败")

    def show():
        """只归因本轮启动新增的一组 WebKit PID，出现同名并发进程时停止误计。"""
        prior,_=processes()
        send("Show")
        for _ in range(30):
            time.sleep(.2)
            web,ps=processes()
            kids=[pid for pid,ppid in ps.items() if ppid==host.pid]
            new={pid:kind for pid,kind in web.items() if pid not in prior}
            if len(kids)==1 and set(new.values())==ROLES and len(new)==3:
                tracked.update(panel=kids[0],**{v:k for k,v in new.items()})
                return
        raise RuntimeError("无法唯一归因新面板及三类网页进程")

    def close():
        """只请求测试端自主收起，确认其本次创建的面板和全部关联网页进程均已结束。"""
        send("Hide")
        ids=set(tracked.values())-{host.pid}
        for _ in range(60):
            time.sleep(.15)
            web,ps=processes()
            if not ids.intersection(set(web)|set(ps)):
                tracked.clear()
                tracked["host"]=host.pid
                return
        raise RuntimeError("存在未在规定时间释放的面板子进程")

    try:
        time.sleep(1.5)
        sample("cold")
        interval("background_idle",2 if quick else 60)
        interval("background_copy",5 if quick else 120,copies=10 if quick else 270)
        show()
        time.sleep(2)
        sample("open")
        for block in range(1,2 if quick else 7):
            interval("copy",8 if quick else 480,block,16 if quick else 1080)
            interval("rest",3 if quick else 120,block)
        close()
        sample("closed")
        for i in range(1,2 if quick else 19):
            show()
            time.sleep(2)
            sample("cycle_open",i)
            time.sleep(1)
            close()
            sample("cycle_closed",i)
            time.sleep(1)
        interval("final_copy",4 if quick else 90,copies=8 if quick else 200)
        interval("final_idle",3 if quick else 120)
        sample("end")
    finally:
        if writer and writer.poll() is None:
            writer.terminate()
            writer.wait(timeout=5)
        host.stdin.close()
        try:
            host.wait(timeout=8)
        except subprocess.TimeoutExpired:
            host.terminate()
            host.wait(timeout=5)
        subprocess.run([work/"writer",identifier],cwd=home,env=env,check=True)
        log.close()
        data.close()
    rows=[json.loads(s) for s in (out/"samples.jsonl").read_text().splitlines()]
    probes=[json.loads(s[6:]) for s in (out/"probe.log").read_text().splitlines() if s.startswith("PROBE ")]
    if not probes or any(p["focused"] for p in probes):
        raise RuntimeError("需复核面板激活状态或缺失的页面探针")
    duration=next(r['t'] for r in rows if r['phase']=='closed')-next(r['t'] for r in rows if r['phase']=='open')
    if not quick and (duration<3600 or rows[-1]['db'][0]!=100):
        raise RuntimeError("面板运行时长或历史数量不符")
    print("完成，实际开窗秒数",round(duration,2),"末次库统计",rows[-1]['db'],"页面探针",len(probes))


if __name__=="__main__":
    if platform.system()!="Darwin":
        raise SystemExit("此脚本只支持 macOS")
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output",type=Path,help="新建的报告目录，已有路径不覆盖")
    parser.add_argument("--quick",action="store_true",help="仅验证探针，不当作长测结果")
    args=parser.parse_args()
    args.output.mkdir(parents=True,exist_ok=False)
    with tempfile.TemporaryDirectory(prefix="ClipNest-Soak.") as temp:
        run(Path(temp),args.output.resolve(),args.quick)
