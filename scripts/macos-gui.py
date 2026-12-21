#!/usr/bin/env python3
"""macOS 可见窗口验收。默认只构建并检查隔离条件，不打开 GUI、不注册快捷键。"""
import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path
import platform
import runpy
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
RESIDENT = runpy.run_path(str(ROOT/'scripts/resident-macos.py'))
BASE = RESIDENT['HELPERS']
substitute = BASE['substitute']
BINARY = 'clipnest_gui_check'

# 普通窗口、快捷键入口、工具生命周期照常执行。探针只旁观，不修改 visibility 或主动发刷新事件。
OBSERVER = '''
/** 采样当前模块、可见性和焦点标记，不读取搜索文字、路径或剪贴板正文。 */
function reportAcceptance() {
  const id = ['launcher','clipboard','tools','monitor','settings'].indexOf(current);
  native.call('guiProbe',{data:[Date.now(),id,Number(!document.hidden),Number(document.hasFocus()),
    Number(window.toolbox.active(current)),CLIP_ITEMS.length,Number(Boolean(shortcut.error))]}).catch(()=>{});
}
window.addEventListener('focus',reportAcceptance);
window.addEventListener('blur',reportAcceptance);
window.addEventListener('toolbox-change',reportAcceptance);
setInterval(reportAcceptance,5000);
reportAcceptance();
'''
GUARD = '''
if args[1]=="awake" {
    guard let session = CGSessionCopyCurrentDictionary() as? [String:Any],
          session["kCGSSessionOnConsoleKey"] as? Bool == true,
          session["CGSSessionScreenIsLocked"] as? Bool != true,
          CGDisplayIsAsleep(CGMainDisplayID()) == 0 else { exit(1) }
    exit(0)
}
'''
CONFLICT = '''
#include <Carbon/Carbon.h>
#include <stdio.h>
// 仅在显式的交互冲突试验期间临时占用默认组合，管道关闭即注销，不生成任何键盘事件。
int main(void) {
    EventHotKeyRef ref = NULL;
    EventHotKeyID id = { 0x434e5354, 1 };
    if (RegisterEventHotKey(kVK_Space, controlKey | optionKey, id,
                            GetApplicationEventTarget(), 0, &ref) != noErr) return 1;
    puts("ready"); fflush(stdout);
    (void)getchar();
    return UnregisterEventHotKey(ref)==noErr ? 0 : 2;
}
'''


def prepare(work):
    """在临时目录中创建带独立应用标识和命名板的同源构建，不向候选或现有安装写入。"""
    src, repo = ROOT/'src-tauri', work/'src-tauri'
    repo.mkdir()
    for name in ['src','icons']:
        shutil.copytree(src/name, repo/name)
    for name in ['build.rs','Cargo.lock','Cargo.toml','tauri.conf.json']:
        shutil.copyfile(src/name,repo/name)
    for name in ['Cargo.lock','Cargo.toml']:
        substitute(repo/name,[('name = "clipnest"',f'name = "{BINARY}"')])
    ident='app.clipnest.guicheck.'+uuid.uuid4().hex
    substitute(repo/'tauri.conf.json',[('app.clipnest.mac',ident),('"ClipNest"','"ClipNest GUI Check"')])
    # 在副本构建桌面资源，避免把工作区中上次生成的页面当成本轮结果。
    for filename in ['index.html','home.html','design-spec.html','styles.css','app.js','ui.js','clipboard.js',
                     'tools.js','config.js','release.js','manifest.webmanifest','version.json','README.md',
                     'fill-recipe.schema.json','fill-recipes.example.json']:
        shutil.copyfile(ROOT/filename,work/filename)
    (work/'assets').symlink_to(ROOT/'assets')
    (work/'scripts').mkdir()
    shutil.copyfile(ROOT/'scripts/build.mjs',work/'scripts/build.mjs')
    shutil.copytree(ROOT/'desktop',work/'desktop')
    subprocess.run(['node','scripts/build.mjs'],cwd=work,check=True)
    web=work/'build/desktop'
    with (web/'desktop.mjs').open('a') as f:
        f.write(OBSERVER)
    # 文件和文本工具的复制按钮也只回写命名板，浏览器不能退回用户的系统剪贴板。
    tools=web/'tools.js'
    code=tools.read_text()
    start=code.index('  function legacyCopy(')
    end=code.index('  function setHint(',start)
    tools.write_text(code[:start]+'''  /** 隔离版复制只允许调用被重定向至命名板的本地命令。 */
  function copyText(text) {return nativeCall('copyPrivate',{text});}
''' + code[end:])
    mac=repo/'src/macos.rs'
    code=mac.read_text()
    code=code[:code.index('let source = NSWorkspace::')]+'let source=String::from("测试素材");\n'+code[code.index('Some(Ok(Some((source, content))))'):]
    code=code[:code.index('pub fn change_login_item')]+'''pub fn change_login_item(_:bool)->Result<LoginStatus,String> {
    Err("验收实例不修改登录项".into())
}

'''+code[code.index('/// 判断本次是否由登录项'):]
    mac.write_text(code.replace('NSPasteboard::generalPasteboard()', 'fixture()')
                   .replace('NSWindow, NSWorkspace', 'NSWindow')
                   .replace('ClipNestMainWindow','ClipNestGuiCheckWindow')+'''
/// 使用本次运行的唯一命名板，未配置时退出，严禁回退到通用板。
fn fixture() -> objc2::rc::Retained<NSPasteboard> {
    let name=std::env::var("CLIPNEST_BOARD").unwrap();
    assert!(name.starts_with("app.clipnest.guicheck."));
    NSPasteboard::pasteboardWithName(&objc2_foundation::NSString::from_str(&name))
}
''')
    panel=repo/'src/panel.rs'
    substitute(panel,[('tauri::generate_handler![','tauri::generate_handler![gui_probe,'),
                      ('.focused(false)', '.focused(false).incognito(true)'),
                      ('.title("ClipNest")','.title("ClipNest · 隔离验收")')])
    with panel.open('a') as f:
        f.write('''
/// 记录原生窗口状态与页面标记，未能确定时不把窗口计为已聚焦。
#[tauri::command]
fn gui_probe(app:AppHandle,data:Vec<i64>) {
    if let Some(w)=app.get_webview_window("main") {
        let record=serde_json::json!({"pid":std::process::id(),"visible":w.is_visible().ok(),
            "key":w.is_focused().ok(),"data":data});
        eprintln!("GUI {}",record);
    }
}
''')
    substitute(repo/'src/tools.rs',[('let dialog = rfd::FileDialog::new();',
        'let dialog = rfd::FileDialog::new().set_directory(std::env::var("CLIPNEST_FILES").unwrap());')])
    tray=repo/'src/tray.rs'
    substitute(tray,[('crate::shortcut::init(self.ivars().host.clone());','''crate::shortcut::init(self.ivars().host.clone());
            // 控制端退出时仅结束本次测试实例，不按进程名查杀任何程序。
            std::thread::spawn(|| {
                use std::io::Read;
                let _=std::io::stdin().read(&mut [0]);
                platform::quit();
            });''')])
    if any('generalPasteboard' in p.read_text() for p in (repo/'src').glob('*.rs')):
        raise RuntimeError('发现通用剪贴板引用')
    if 'navigator.clipboard' in tools.read_text() or '!document.hidden' not in (web/'desktop.mjs').read_text():
        raise RuntimeError('未通过页面隔离或可见性检查')
    for name in ['desktop.mjs','tools.js']:
        subprocess.run(['node','--check',web/name],check=True)
    (work/'conflict.c').write_text(CONFLICT)
    (work/'fixture.swift').write_text(RESIDENT['WRITER'].replace('if args[1]=="locked"',GUARD+'if args[1]=="locked"')
                                      .replace('app.clipnest.resident.','app.clipnest.guicheck.'))
    subprocess.run(['cc',work/'conflict.c','-framework','Carbon','-o',work/'conflict'],check=True)
    subprocess.run(['swiftc',work/'fixture.swift','-o',work/'fixture'],check=True)
    target=platform.machine().replace('arm64','aarch64')+'-apple-darwin'
    env=dict(os.environ,MACOSX_DEPLOYMENT_TARGET='13.0',CARGO_TARGET_DIR=str(src/'target'))
    subprocess.run(['cargo','build','--release','--offline','--locked','--target',target],cwd=repo,env=env,check=True)
    shutil.copy2(src/'target'/target/'release'/BINARY,work/BINARY)
    return ident


def screen_ready(work):
    """只读取是否为当前控制台、未锁屏且显示器醒着，任何未知情况都拒绝启动。"""
    return subprocess.run([work/'fixture','awake'],cwd=work).returncode==0


def visible_span(lines):
    """按同一面板连续两次报告的状态累计可见时长。隐藏、重开和长缺口不跨段衔接。"""
    previous=None
    seconds={key:0 for key in ['launcher','clipboard','tools','monitor','settings']}
    longest=total=0
    for line in lines:
        if not line.startswith('GUI '):
            continue
        r=json.loads(line[4:])
        timestamp,tab,visible,focused,active,_,_=r['data']
        ok=visible and focused and active and r['key'] and r['visible'] and 0<=tab<len(seconds)
        if previous and ok and previous[1:]==(r['pid'],tab) and 0<=timestamp-previous[0]<=8000:
            interval=(timestamp-previous[0])/1000
            seconds[list(seconds)[tab]]+=interval
            total+=interval
            longest=max(total,longest)
        else:
            total=0
        previous=(timestamp,r['pid'],tab) if ok else None
    return {'activeSeconds':seconds,'longestSamePageSeconds':longest}


def processes():
    """按本次临时程序名称列出父子关系，WebKit 只保留候选 PID 和角色。"""
    web,children={},{}
    for row in subprocess.check_output(['ps','-axo','pid=,ppid=,comm='],text=True).splitlines():
        pid,ppid,cmd=row.split(None,2)
        key=cmd.split('.')[-1]
        if 'com.apple.WebKit.' in cmd and key in BASE['ROLES']:
            web[int(pid)]=key
        if cmd.endswith('/'+BINARY):
            children[int(pid)]=int(ppid)
    return web,children


def schedule(command):
    """返回请求的虚构素材时序。整轮含五次静置与恢复，不触发页面导航或界面刷新。"""
    plan=RESIDENT['PLAN']
    if command=='mixed75':
        return plan*5
    return [row for row in plan if row[0]==command and row[2]]


def interactive(work,ident,out,conflict):
    """等待操作者真实按键和点击，只向隔离命名板写入素材，采集状态与各独立进程用量。"""
    import select
    import zipfile
    if not sys.stdin.isatty() or not screen_ready(work):
        raise RuntimeError('需要获准使用的未锁屏测试桌面和本地交互终端')
    home=work/'home'
    folder=home/'fixtures'
    sample=folder/'样例 文件'
    sample.mkdir(parents=True)
    with zipfile.ZipFile(folder/'reference.zip','w') as z:
        for i in range(1,9):
            name=f'样例 文件 {i}.txt'
            (sample/name).write_text('虚构内容 '+str(i))
            z.write(sample/name,name)
    (folder/'broken.zip').write_text('invalid archive fixture')
    env=dict(os.environ,HOME=str(home),CFFIXED_USER_HOME=str(home),CLIPNEST_BOARD=ident+'-board',CLIPNEST_FILES=str(folder))
    lib=ctypes.CDLL('/usr/lib/libproc.dylib')
    known,_=processes()
    holder=host=writer=None
    tracked={}
    pending=[]
    workload=''
    deadline=0
    tracker=out/'processes.jsonl'
    log=out/'visibility.log'
    print('仅在隔离桌面操作。终端命令 text / paths / images / mixed / large / mixed75 / release / quit',flush=True)
    try:
        if conflict:
            holder=subprocess.Popen([work/'conflict'],cwd=home,env=env,stdin=subprocess.PIPE,stdout=subprocess.PIPE)
            if holder.stdout.readline()!=b'ready\n':
                raise RuntimeError('不能预占默认快捷键，停止冲突测试')
        with log.open('w') as events,tracker.open('w') as metrics:
            host=subprocess.Popen([work/BINARY,'--background'],cwd=home,env=env,stdin=subprocess.PIPE,stderr=events)
            started=time.monotonic()
            next_screen=started+5
            while host.poll() is None:
                if time.monotonic()>=next_screen:
                    if not screen_ready(work):
                        print('桌面不可用，结束当前测试')
                        break
                    next_screen=time.monotonic()+5
                web,children=processes()
                panels=[pid for pid,parent in children.items() if parent==host.pid]
                live=set(web)|set(children)
                marker=''
                if tracked and live.isdisjoint(tracked.values()):
                    marker='released'
                    tracked.clear()
                if panels and not tracked:
                    new={pid:k for pid,k in web.items() if pid not in known}
                    if len(panels)==1 and len(new)==3 and set(new.values())==BASE['ROLES']:
                        tracked={'panel':panels[0],**{k:pid for pid,k in new.items()}}
                        marker='opened'
                    else:
                        marker='unattributed'
                elif not panels and not tracked:
                    known=web
                record={'utc':time.time(),'t':round(time.monotonic()-started,3),'state':marker,'workload':workload}
                for role,pid in dict(host=host.pid,**tracked).items():
                    if pid!=host.pid and pid not in live:
                        continue
                    try:
                        record[role]=BASE['memory'](lib,pid)
                    except (ValueError,RuntimeError,subprocess.CalledProcessError):
                        record[role]={'pid':pid,'missing':True}
                print(json.dumps(record),file=metrics,flush=True)
                if writer and writer.poll() is not None:
                    if writer.returncode:
                        raise RuntimeError('命名板写入失败')
                    writer=None
                if not writer and workload and time.monotonic()>=deadline:
                    workload=''
                    if not pending:
                        print('本轮素材结束',flush=True)
                if pending and not workload:
                    workload,seconds,count=pending.pop(0)
                    deadline=time.monotonic()+seconds
                    if count:
                        pics=[ROOT/f'assets/icon-{i}.png' for i in [192,256,512,1024]]
                        writer=subprocess.Popen([work/'fixture',env['CLIPNEST_BOARD'],workload,str(count),str(seconds),*pics],cwd=sample,env=env)
                    print('阶段',workload,count,seconds,flush=True)
                if not select.select([sys.stdin],[],[],1.5)[0]:
                    continue
                command=sys.stdin.readline().strip()
                if command in ('quit',''):
                    break
                if command=='release' and holder and not holder.stdin.closed:
                    holder.stdin.close()
                    if holder.wait(timeout=5):
                        raise RuntimeError('冲突占用程序退出异常')
                    print('已解除临时占用',flush=True)
                elif not pending and not workload:
                    pending=schedule(command)
    finally:
        if writer and writer.poll() is None:
            writer.terminate()
            writer.wait(timeout=5)
        for p in [holder,host]:
            if p and not p.stdin.closed:
                p.stdin.close()
                try:
                    p.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    p.terminate()
                    p.wait(timeout=5)
        subprocess.run([work/'fixture',env['CLIPNEST_BOARD']],cwd=home,env=env,check=True)
        if log.exists():
            result=visible_span(log.read_text().splitlines())
            (out/'visible.json').write_text(json.dumps(result,indent=2)+'\n')
            print(result)


def main():
    """默认仅构建，手动指定交互参数并核实环境后才能使用真实桌面。"""
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--interactive',type=Path,metavar='新证据目录')
    parser.add_argument('--conflict',action='store_true',help='在隔离桌面启动前预占默认热键')
    args=parser.parse_args()
    if platform.system()!='Darwin':
        parser.error('仅支持 macOS')
    if args.conflict and not args.interactive:
        parser.error('冲突模式仅限交互验收')
    with tempfile.TemporaryDirectory(prefix='ClipNest-Visible.') as temp:
        work=Path(temp)
        ident=prepare(work)
        print('隔离版 SHA-256',hashlib.sha256((work/BINARY).read_bytes()).hexdigest())
        if not args.interactive:
            print('仅完成编译。当前可见桌面检查',screen_ready(work),'未启动应用，未注册快捷键。')
            return
        args.interactive.mkdir(parents=True,exist_ok=False)
        interactive(work,ident,args.interactive.resolve(),args.conflict)


if __name__=='__main__':
    main()
