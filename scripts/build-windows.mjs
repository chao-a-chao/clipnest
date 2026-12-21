#!/usr/bin/env node
// 默认在 Windows x64 上用 MSVC 打包。macOS 交叉构建需显式指定 gnullvm 工具链。
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdirSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = process.env.CLIPNEST_WINDOWS_TARGET || 'x86_64-pc-windows-msvc';
if (!['x86_64-pc-windows-gnullvm', 'x86_64-pc-windows-msvc'].includes(target)) throw Error('只支持 Windows x64 目标');
const { version, assets } = JSON.parse(readFileSync(path.join(root,'version.json'),'utf8'));
const output = path.resolve(root, process.env.CLIPNEST_OUT || 'release');
const dir = path.resolve(root,process.env.CARGO_TARGET_DIR || 'src-tauri/target',target,'release');

/** 在原项目目录执行构建步骤，失败即终止，不复用旧安装包。 */
function run(cmd,args) {
  const result = spawnSync(cmd,args,{cwd:root,stdio:'inherit'});
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(cmd + ' 执行失败');
}

/** 校验 Windows PE 文件头，可选检查目标体系结构，防止错装宿主机程序。 */
function checkPE(file, machine) {
  const bytes = readFileSync(file);
  const offset = bytes.readUInt32LE(0x3c);
  if (bytes.readUInt16LE(0) !== 0x5a4d || bytes.readUInt32LE(offset) !== 0x4550 ||
      (machine && bytes.readUInt16LE(offset+4) !== machine)) throw Error('Windows 二进制无效 ' + file);
}

run(process.execPath,['scripts/build.mjs']);
run('cargo',['build','--manifest-path','src-tauri/Cargo.toml','--locked','--release','--target',target]);
checkPE(path.join(dir,'clipnest.exe'),0x8664);
const args = ['bundle','--ci','--target',target,'--bundles','nsis'];
if (target.endsWith('gnullvm')) {
  // Tauri 的自动附带逻辑仅识别 -gnu 后缀，LLVM 目标也需要同一份 x64 动态加载器。
  const loader = path.join(dir,'WebView2Loader.dll');
  checkPE(loader,0x8664);
  args.push('--config', JSON.stringify({bundle:{resources:{[loader]:'WebView2Loader.dll'}}}));
}
if (process.env.TAURI_CLI_JS) run(process.execPath,[process.env.TAURI_CLI_JS,...args]);
else run('cargo',['tauri',...args]);
const setup = path.join(dir,'bundle','nsis',`ClipNest_${version}_x64-setup.exe`);
checkPE(setup);
mkdirSync(output,{recursive:true});
copyFileSync(setup,path.join(output,assets.windows));
console.log('Windows x64 候选包',path.join(output,assets.windows));
