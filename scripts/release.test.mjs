// 在临时目录中用虚构包验证实际流水线的只读门槛和校验和步骤。绝不执行发布步骤。
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const workflows = new URL('../.github/workflows/',import.meta.url);
const release = readFileSync(new URL('release.yml',workflows),'utf8');
const windows = readFileSync(new URL('windows.yml',workflows),'utf8');
const version = JSON.parse(readFileSync(new URL('../version.json',import.meta.url),'utf8'));
const tag = 'v' + version.version;

/** 只截取指定的非发布步骤，避免执行后面的上传、创建或替换发行命令。 */
function step(name) {
  assert.ok(['Resolve version and verify tag','Checksums'].includes(name));
  const body = release.split('      - name: ' + name + '\n')[1]?.split('\n      - ')[0];
  const code = body?.split('        run: |\n')[1]?.replace(/^          /gm,'');
  assert.ok(code && !code.includes('gh release') && !code.includes('${{'));
  return code;
}

/** 创建仅含版本信息的临时目录，命令不继承令牌和真实 GitHub 运行环境。 */
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(),'clipnest-gates-'));
  t.after(() => rmSync(cwd,{recursive:true,force:true}));
  writeFileSync(join(cwd,'version.json'),JSON.stringify(version));
  const output = join(cwd,'output');
  const run = (code,env={}) => spawnSync('bash',['-ec',code],{cwd,encoding:'utf8',
    env:{PATH:process.env.PATH,HOME:cwd,GITHUB_OUTPUT:output,...env}});
  return {cwd,output,run};
}

test('只有版本一致的标签通过，手动重跑不能借用分支或其他标签',t => {
  const {run,output} = fixture(t);
  const script = step('Resolve version and verify tag');
  for (const [type,name,input] of [['branch','main',tag],['tag','v0.0.0',tag],['tag',tag,'v0.0.0']]) {
    assert.equal(run(script,{GITHUB_REF_TYPE:type,GITHUB_REF_NAME:name,REQUESTED_TAG:input}).status,1);
  }
  for (const input of ['',tag]) {
    const result = run(script,{GITHUB_REF_TYPE:'tag',GITHUB_REF_NAME:tag,REQUESTED_TAG:input});
    assert.equal(result.status,0,result.stderr);
  }
  assert.equal(readFileSync(output,'utf8'),('version='+version.version+'\ntag='+tag+'\n').repeat(2));
});

test('缺包、空包和构建后被修改的包会阻止发行，合并清单可独立验算且不包含自身',t => {
  const {run,cwd} = fixture(t);
  const script = step('Checksums');
  const dir = join(cwd,'release');
  mkdirSync(dir);
  const files = [version.assets.macos, version.assets.windows, version.assets.dmg,
    `ClipNest-${version.version}-macos.app.tar.gz`, version.assets.web];
  for (const f of files) writeFileSync(join(dir,f),'fixture '+f);
  const line=f=>createHash('sha256').update('fixture '+f).digest('hex')+'  '+f+'\n';
  const mac=join(dir,'SHA256SUMS-macos.txt'),win=join(dir,'SHA256SUMS-windows.txt');
  writeFileSync(mac,line(files[2])+line(files[0])+line(files[3]));
  assert.ok(run(script).status>0,'不接受缺少 Windows 构建清单的包');
  writeFileSync(win,line(files[1]));
  for (const f of files) {
    rmSync(join(dir,f));
    assert.ok(run(script).status>0);
    writeFileSync(join(dir,f),'');
    assert.ok(run(script).status>0);
    writeFileSync(join(dir,f),'different non-empty binary');
    // 网页包没有构建机校验清单，内容变化只能靠统一清单事后验算；其余包必须在发行前被发现。
    if (f !== version.assets.web) {
      assert.ok(run(script).status>0,'必须在生成统一清单之前发现改动');
    }
    writeFileSync(join(dir,f),'fixture '+f);
  }
  writeFileSync(join(dir,'SHA256SUMS.txt'),'stale');
  const result=run(script);
  assert.equal(result.status,0,result.stderr);
  const text=readFileSync(join(dir,'SHA256SUMS.txt'),'utf8');
  for (const f of files) assert.ok(text.includes(f));
  for (const alias of ['ClipNest-macos.dmg','ClipNest-macos.zip','ClipNest-windows-x64-setup.exe','ClipNest-web.zip']) {
    assert.ok(text.includes(alias), '稳定文件名别名应进入校验和清单: ' + alias);
  }
  assert.ok(!text.includes('SHA256SUMS'));
  const verify='cd release && sha256sum -c SHA256SUMS.txt';
  assert.equal(run(verify).status,0);
  writeFileSync(join(dir,files[0]),'changed');
  assert.ok(run(verify).status>0);
});

test('发布依赖三端构建，Windows 每个外部命令的失败都能停止后续步骤',()=>{
  assert.match(release,/publish:\s+name: Publish GitHub Release\s+needs: \[web, macos, windows\]/);
  assert.match(release,/uses: \.\/\.github\/workflows\/windows.yml\s+with:\s+artifact: release-windows/);
  assert.match(windows,/run: .\/scripts\/verify-windows.ps1/);
  for (const section of windows.split('\n      - ')) {
    const commands=section.match(/^\s*(?:run: )?(?:node|cargo|npm) /gm) || [];
    assert.ok(commands.length<=1,'PowerShell 同一步只运行一个外部命令，避免覆盖异常退出码 '+commands.join(','));
  }
});

test('两条 macOS 流水线均要求通用架构和实际应用版本匹配',()=>{
  for (const wf of [release,readFileSync(new URL('ci.yml',workflows),'utf8')]) {
    assert.ok(/for arch in arm64 x86_64; do\s+lipo .* -verify_arch "\$arch"/.test(wf));
    assert.ok(/test .*CFBundleShortVersionString.* = "\$VERSION"/.test(wf));
  }
});

test('单独手动运行 CI 只准备候选，既不调用发行任务，也不触发 Pages 部署',()=>{
  const ci=readFileSync(new URL('ci.yml',workflows),'utf8');
  const pages=readFileSync(new URL('pages.yml',workflows),'utf8');
  assert.match(ci,/^  workflow_dispatch:$/m);
  assert.match(ci,/^  pull_request:$/m);
  assert.match(ci,/uses: \.\/\.github\/workflows\/windows.yml/);
  for(const wf of [ci,windows]) {
    assert.match(wf,/^  contents: read$/m);
    assert.doesNotMatch(wf,/\bwrite(?:-all)?\s*$|deploy-pages|gh (?:release|workflow run)|(?:release|pages)\.yml/m);
    assert.match(wf,/actions\/upload-artifact@/);
  }
  for(const wf of [pages,release]) {
    assert.doesNotMatch(wf,/^  (?:workflow_run|workflow_call|pull_request):/m);
  }
  assert.match(release,/^  push:\s+tags:\s+- 'v\*'/m);
  assert.doesNotMatch(release,/^    branches:/m);
  // 默认分支推送可能匹配 Pages 路径，不能用一次 main 推送冒充独立验证。
  assert.match(pages,/^  push:\s+branches: \[main\]\s+paths:/m);
});

test('三端 Rust 构建在首次 cargo 命令前恢复依赖缓存，仅 main 保存缓存',()=>{
  const ci=readFileSync(new URL('ci.yml',workflows),'utf8');
  for (const wf of [ci,release,windows]) {
    const cache=wf.indexOf('- name: Restore Rust build cache');
    assert.ok(cache>=0,'缺少 Restore Rust build cache 步骤');
    assert.ok(cache<wf.indexOf('cargo test'),'缓存恢复必须在首次 cargo test 之前');
    assert.match(wf,/uses: Swatinem\/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0 # v2\.9\.3/);
    assert.match(wf,/workspaces: src-tauri -> target/);
    assert.match(wf,/shared-key: clipnest-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-release-v1/);
    assert.match(wf,/cache-bin: false/);
    assert.match(wf,/save-if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}/);
    assert.doesNotMatch(wf,/cache-(?:key|version)|save-if: true/);
  }
});

test('Release 说明最上方是按平台区分的最新版下载表，链接固定指向 latest', () => {
  const downloadAt = release.indexOf('## 下载（最新版');
  const notesAt = release.indexOf('## 更新内容');
  assert.ok(downloadAt >= 0 && notesAt > downloadAt, '下载表应在更新内容之前');
  for (const name of ['ClipNest-macos.dmg','ClipNest-macos.zip','ClipNest-windows-x64-setup.exe','ClipNest-web.zip']) {
    assert.ok(release.includes('releases/latest/download/' + name) || release.includes('${LATEST}/' + name), name);
    assert.ok(readFileSync(new URL('../README.md', import.meta.url), 'utf8')
      .includes('https://github.com/chao-a-chao/clipnest/releases/latest/download/' + name), 'README 应直链最新版 ' + name);
  }
  const helpers = readFileSync(new URL('../release.js', import.meta.url), 'utf8');
  assert.ok(helpers.includes("'/releases/latest/download/' + name"));
  assert.doesNotMatch(helpers, /releases\/download\/v/);
});
