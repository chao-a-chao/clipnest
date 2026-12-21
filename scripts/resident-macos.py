#!/usr/bin/env python3
"""在独立命名剪贴板上分层测量 macOS 常驻端，禁止启动面板、激活、注册快捷键或访问通用板。"""
import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path
import platform
import runpy
import shutil
import sqlite3
import subprocess
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
HELPERS = runpy.run_path(str(ROOT/'scripts/soak-macos.py'))
substitute = HELPERS['substitute']
BINARY = 'clipnest_resident_probe'
MODES = ['binary', 'watch', 'app', 'app-watch', 'item', 'symbol']
# 每轮十五分钟，包含相同的负载和恢复时间，方便比较不同轮次的末值。
PLAN = [('idle', 90, 0), ('text', 120, 120), ('paths', 120, 80), ('images', 120, 60),
        ('large', 90, 30), ('mixed', 180, 360), ('rest', 180, 0)]

VM = """
#include <mach/mach.h>
// 只查询当前测试进程，按系统结构字段返回字节，不获取其他进程任务端口。
int clipnest_vm(unsigned long long *out) {
    task_vm_info_data_t info = {0};
    mach_msg_type_number_t len = TASK_VM_INFO_COUNT;
    int result = task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&info, &len);
    if (result != KERN_SUCCESS) return result;
    out[0]=info.internal; out[1]=info.external; out[2]=info.compressed;
    out[3]=info.reusable; out[4]=info.resident_size_peak; out[5]=info.resident_size;
    return 0;
}
"""
COUNTERS = """
/// 按控制管道请求读取自身内存，不在测试进程内主动轮询。
fn probe() {
    use std::io::{BufRead, Write};
    extern "C" { fn clipnest_vm(out: *mut u64) -> i32; }
    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        assert_eq!(line,"sample");
        let mut values=[0u64;6];
        // 辅助函数固定写入六个 64 位数字，数组在同步调用期间有效。
        assert_eq!(unsafe {clipnest_vm(values.as_mut_ptr())},0);
        println!("{:?}",values);
        std::io::stdout().flush().unwrap();
    }
}
"""
WRITER = r'''
import AppKit
let args = CommandLine.arguments
if args[1]=="locked" {
    let session = CGSessionCopyCurrentDictionary() as? [String:Any]
    exit(session?["CGSSessionScreenIsLocked"] as? Bool == true && CGDisplayIsAsleep(CGMainDisplayID()) != 0 ? 0 : 1)
}
precondition(args[1].hasPrefix("app.clipnest.resident."))
let board = NSPasteboard(name: NSPasteboard.Name(args[1]))
if args.count==2 {board.releaseGlobally(); exit(0)}
let phase=args[2], count=Int(args[3])!, seconds=Double(args[4])!
let pictures=try args.dropFirst(5).map {try Data(contentsOf: URL(fileURLWithPath:$0))}
let files=(1...8).map { URL(fileURLWithPath:"样例 文件 \($0).txt", relativeTo:URL(fileURLWithPath:FileManager.default.currentDirectoryPath,isDirectory:true)).absoluteURL as NSURL }
let start=ProcessInfo.processInfo.systemUptime
for i in 0..<count {
    autoreleasepool {
        let kind = phase=="mixed" ? ["text","paths","link","images","text","private"][i%6] : phase
        board.clearContents()
        switch kind {
        case "paths": precondition(board.writeObjects(Array(files.prefix(1+i%8))))
        case "images": precondition(board.setData(pictures[i%pictures.count],forType:.png))
        case "private":
            let item=NSPasteboardItem()
            precondition(item.setString("DO-NOT-STORE-FIXTURE",forType:.string))
            precondition(item.setString("1",forType:.init("org.nspasteboard.ConcealedType")))
            precondition(board.writeObjects([item]))
        case "link": precondition(board.setString("https://example.invalid/test/\(i)",forType:.string))
        default:
            let size = kind=="large" ? [16384,131072,524288][i%3] : [4,64,2048][i%3]
            precondition(board.setString("虚构 \(phase) \(i)\n"+String(repeating:"测", count:size),forType:.string))
        }
    }
    let delay=start+Double(i+1)*seconds/Double(count)-ProcessInfo.processInfo.systemUptime
    if delay>0 { Thread.sleep(forTimeInterval:delay) }
}
'''


def build(work, out):
    """只改临时 Rust 副本，保留原生采集、存储及状态栏实现，在启动入口选择待对照的组件。"""
    src, temp = ROOT/'src-tauri', work/'src-tauri'
    temp.mkdir()
    for name in ['src', 'icons']:
        shutil.copytree(src/name, temp/name)
    for name in ['build.rs','Cargo.lock','Cargo.toml','tauri.conf.json']:
        shutil.copyfile(src/name,temp/name)
    for name in ['Cargo.lock','Cargo.toml']:
        substitute(temp/name,[('name = "clipnest"',f'name = "{BINARY}"')])
    ident = 'app.clipnest.resident.'+uuid.uuid4().hex
    substitute(temp/'tauri.conf.json',[('app.clipnest.mac',ident)])
    shutil.copyfile(ROOT/'version.json',work/'version.json')
    (work/'assets').symlink_to(ROOT/'assets')
    (work/'build').mkdir()
    shutil.copytree(ROOT/'build/desktop',work/'build/desktop')
    mac=temp/'src/macos.rs'
    code=mac.read_text()
    lo=code.index('let source = NSWorkspace::')
    hi=code.index('Some(Ok(Some((source, content))))',lo)
    mac.write_text(code[:lo]+'let source=String::from("虚构应用");\n'+code[hi:])
    substitute(mac,[('NSPasteboard::generalPasteboard()', 'fixture()')])
    with mac.open('a') as f:
        f.write('''
/// 仅连接隔离样本板。缺失环境变量时直接退出。
fn fixture() -> objc2::rc::Retained<NSPasteboard> {
    let id=std::env::var("CLIPNEST_BOARD").unwrap();
    assert!(id.starts_with("app.clipnest.resident."));
    NSPasteboard::pasteboardWithName(&objc2_foundation::NSString::from_str(&id))
}
''')
    tray=temp/'src/tray.rs'
    code=tray.read_text()
    a=code.index('            let item = NSStatusBar')
    b=code.index('            crate::shortcut::init')
    c=code.index('        /// 处理用户从访达')
    item=code[a:b].replace('if let Some(button) = item.button(self.mtm()) {',
        '''item.setVisible(false);
            assert!(!item.isVisible());
            let button = item.button(self.mtm()).expect("缺少按钮");
            if mode=="symbol" {''')
    code=code[:a]+'''            let mode=std::env::var("CLIPNEST_MODE").unwrap();
            if mode=="symbol" || mode=="item" {
'''+item+'''            }
            if mode!="app" {self.ivars().host.listen::<platform::Clipboard>().unwrap();}
            std::thread::spawn(|| { crate::probe(); platform::quit(); });
        }

'''+code[c:]
    tray.write_text(code.replace('NSApplicationActivationPolicy::Accessory','NSApplicationActivationPolicy::Prohibited')
                   .replace('self.send(Signal::Show);','return false;').replace('return false;\n            false','false'))
    # 即便发生意外的重新打开通知，也不允许临时实例创建或激活面板。
    main=temp/'src/main.rs'
    code=main.read_text().replace('fn main() {','fn original_main() {')
    main.write_text(code+COUNTERS+'''
/// 所有模式均使用同一个程序，保留原程序分支以避免链接时删除面板代码改变映射基线。
fn main() {
    let mode=std::env::var("CLIPNEST_MODE").unwrap();
    assert!(matches!(mode.as_str(),"binary"|"watch"|"app"|"app-watch"|"item"|"symbol"));
    if matches!(mode.as_str(),"binary"|"watch") {
        let h=resident::Host::default();
        if mode=="watch" { h.listen::<platform::Clipboard>().unwrap(); }
        probe();
    } else {
        assert!(!std::env::args().any(|a| a=="--panel"));
        original_main();
    }
}
''')
    substitute(temp/'src/resident.rs',[('let mut child = Command::new', 'assert!(std::env::var_os("CLIPNEST_MODE").is_none());\n        let mut child = Command::new')])
    for token in ['generalPasteboard','shortcut::init(','frontmostApplication(']:
        if any(token in f.read_text() for f in (temp/'src').glob('*.rs') if not f.name.startswith('windows')):
            raise RuntimeError('未能隔离 '+token)
    for name,body in [('vm.c',VM),('fixture.swift',WRITER)]:
        (work/name).write_text(body)
    subprocess.run(['cc','-c',work/'vm.c','-o',work/'vm.o','-mmacosx-version-min=13.0'],check=True)
    subprocess.run(['swiftc',work/'fixture.swift','-o',work/'fixture'],check=True)
    target=platform.machine().replace('arm64','aarch64')+'-apple-darwin'
    env=dict(os.environ,MACOSX_DEPLOYMENT_TARGET='13.0',CARGO_TARGET_DIR=str(src/'target'))
    subprocess.run(['cargo','rustc','--release','--offline','--locked','--bin',BINARY,
                    '--target',target,'--','-C','link-arg='+str(work/'vm.o')],cwd=temp,env=env,check=True)
    shutil.copy2(src/'target'/target/'release'/BINARY,work/BINARY)
    (out/'binary.sha256').write_text(hashlib.sha256((work/BINARY).read_bytes()).hexdigest()+'  '+BINARY+'\n')
    return ident


def snapshot(db):
    """只读取分类数量、最大编号、排除标记命中数及库大小，绝不输出文件路径或正文。"""
    if not db.exists():
        return {}
    conn=sqlite3.connect(db.as_uri()+'?mode=ro',uri=True)
    try:
        kinds=dict(conn.execute('SELECT kind, count(*) FROM clips GROUP BY kind'))
        last,bad=conn.execute("SELECT coalesce(max(id),0),count(*) FILTER (WHERE text='DO-NOT-STORE-FIXTURE') FROM clips").fetchone()
        if bad or sum(kinds.values())>100:
            raise RuntimeError('隐私标记或数量上限异常')
        return dict(last=last,kinds=kinds,mib=round(db.stat().st_size/2**20,3))
    finally:
        conn.close()


def observe(work,ident,mode,trial,log,stream,rounds=0):
    """独立启动一次实验，使用自有管道读内部分类、使用 ps 和 libproc 交叉采样，退出后释放命名板。"""
    home=work/(mode+'-'+str(trial))
    home.mkdir()
    for i in range(1,9):
        (home/f'样例 文件 {i}.txt').write_text('ClipNest 虚构文件 '+str(i))
    name=ident+'.'+uuid.uuid4().hex
    env=dict(os.environ,HOME=str(home),CFFIXED_USER_HOME=str(home),CLIPNEST_MODE=mode,CLIPNEST_BOARD=name)
    if mode in ('item','symbol') and subprocess.run([work/'fixture','locked'],env=env,cwd=home).returncode:
        raise RuntimeError('仅在锁屏且显示器休眠时允许创建隐藏状态项，已停止')
    lib=ctypes.CDLL('/usr/lib/libproc.dylib')
    db=home/'Library/Application Support'/ident/'clipboard/history.sqlite3'
    start=time.monotonic()
    host=subprocess.Popen([work/BINARY,'--background'],env=env,stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE,stderr=log,text=True,cwd=home)
    writer=None

    def sample(stage,block):
        """每帧只存数值，保留单调时间和墙钟以辨别休眠。"""
        import select
        host.stdin.write('sample\n')
        host.stdin.flush()
        if not select.select([host.stdout],[],[],10)[0]:
            raise RuntimeError('测试进程响应超时')
        values=json.loads(host.stdout.readline())
        keys=['internal','external','compressed','reusable','lifetimePeak','vmResident']
        vm={k:round(v/2**20,3) for k,v in zip(keys,values)}
        r=dict(t=round(time.monotonic()-start,3),utc=time.time(),mode=mode,trial=trial,block=block,stage=stage,
               vm=vm,db=snapshot(db),**HELPERS['memory'](lib,host.pid))
        print(json.dumps(r),file=stream,flush=True)
        return r

    try:
        time.sleep(1.0)
        sample('start',0)
        time.sleep(2.0)
        row=sample('ready',0)
        if mode not in ['app','binary'] and row['db'].get('last')!=0:
            raise RuntimeError('未创建空白隔离库')
        if not rounds:
            return
        pics=[ROOT/f'assets/icon-{i}.png' for i in [192,256,512,1024]]
        for block in range(1,rounds+1):
            for stage,seconds,count in PLAN:
                deadline=time.monotonic()+seconds
                if count:
                    writer=subprocess.Popen([work/'fixture',name,stage,str(count),str(seconds),*pics],cwd=home,env=env,stderr=log)
                while time.monotonic()<deadline:
                    time.sleep(min(10,max(0,deadline-time.monotonic())))
                    row=sample(stage,block)
                if count and writer.wait(timeout=30)!=0:
                    raise RuntimeError('素材写入失败')
                print('阶段结束',block,stage,row['db'],flush=True)
        sample('end',rounds)
    finally:
        if writer and writer.poll() is None:
            writer.terminate()
            writer.wait(timeout=5)
        host.stdin.close()
        try:
            status=host.wait(timeout=10)
        except subprocess.TimeoutExpired:
            host.terminate()
            host.wait(timeout=5)
            raise
        subprocess.run([work/'fixture',name],cwd=home,env=env,check=True)
        if status:
            raise RuntimeError(f'测试进程退出异常 {mode} {status}')


def main():
    """正式采样前正反序对照六种常驻配置，长测使用包含隐藏状态项、系统图标及原生监听的配置。"""
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output',type=Path)
    parser.add_argument('--rounds',type=int,default=5,choices=range(1,17))
    parser.add_argument('--no-status-item',action='store_true',help='不创建系统状态项，仅使用无界面 AppKit 监听模式')
    args=parser.parse_args()
    if platform.system()!='Darwin':
        raise SystemExit('仅支持 macOS')
    out=args.output.resolve()
    out.mkdir(parents=True,exist_ok=False)
    modes=MODES[:4] if args.no_status_item else MODES
    with tempfile.TemporaryDirectory(prefix='ClipNest-Resident.') as tmp:
        work=Path(tmp)
        ident=build(work,out)
        with (out/'process.log').open('w') as log,(out/'samples.jsonl').open('w') as stream:
            for trial,order in enumerate([modes,list(reversed(modes)),modes]):
                for mode in order:
                    print('组件对照',trial,mode,flush=True)
                    observe(work,ident,mode,trial,log,stream)
            print('持续采样',modes[-1],args.rounds,flush=True)
            observe(work,ident,modes[-1],3,log,stream,args.rounds)
    print('采样结束',flush=True)


if __name__=='__main__':
    main()
