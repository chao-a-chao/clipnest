#!/usr/bin/env node
/* ClipNest 构建脚本：把可发布的静态站点复制到 dist/，并写入构建信息。
 * 用法：node scripts/build.mjs
 * 环境变量：GITHUB_SHA / GITHUB_REF_NAME / GITHUB_RUN_ID（可选，用于写入 build 信息） */
import { mkdir, readFile, rm, writeFile, stat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');

const FILES = [
  'index.html',
  'home.html',
  'design-spec.html',
  'styles.css',
  'app.js',
  'ui.js',
  'clipboard.js',
  'tools.js',
  'config.js',
  'release.js',
  'manifest.webmanifest',
  'version.json',
  'README.md',
  'fill-recipe.schema.json',
  'fill-recipes.example.json'
];
const DIRS = ['assets'];

async function copyFile(from, to) {
  await mkdir(path.dirname(to), { recursive: true });
  await writeFile(to, await readFile(from));
}

async function copyDir(srcDir, destDir) {
  await mkdir(destDir, { recursive: true });
  for (const entry of await readdir(srcDir, { withFileTypes: true })) {
    const from = path.join(srcDir, entry.name);
    const to = path.join(destDir, entry.name);
    if (entry.isDirectory()) await copyDir(from, to);
    else await copyFile(from, to);
  }
}

async function dirSize(dir) {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await dirSize(full);
    else total += (await stat(full)).size;
  }
  return total;
}

/** 只复制已启用的桌面资源，防止网页原型、账号示例和填充脚本进入应用。 */
async function buildDesktop() {
  const out = path.join(root, 'build', 'desktop');
  await rm(out, {recursive:true, force:true});
  await copyDir(path.join(root,'desktop'),out);
  for (const file of ['config.js','release.js','ui.js','clipboard.js','tools.js','styles.css','assets/icon.svg','assets/donate-wechat.jpg']) {
    await copyFile(path.join(root,file),path.join(out,file));
  }
  const web = await readFile(path.join(root,'index.html'),'utf8');
  /** 复用已有控件，找不到对应边界时停止构建，避免误引入未启用页面。 */
  function fragment(start, end) {
    const from = web.indexOf(start), to = web.indexOf(end,from);
    if (from < 0 || to < 0) throw new Error('桌面组件不存在 ' + start);
    return web.slice(from,to + end.length);
  }
  const page = path.join(out,'index.html');
  const html = (await readFile(page,'utf8'))
    .replace('<!-- icons -->',fragment('<svg class="svg-sprite"','</svg>'))
    .replace('<!-- clipboard -->',fragment('<section class="view active" id="view-clipboard"','</section>')
      .replace('view active','view').replace('macOS 桌面版自动记录最近复制的内容，最多保存 100 条。','自动保存在本机，最多 100 条。')
      .replace('本地已保存','已保存 <span id="clipCount">0</span> 条'))
    .replace('<!-- tools -->',fragment('<section class="view" id="view-tools"','</section>')
      .replace('>常用工具</h1>', '>压缩与解压</h1>').replace(/支持 ZIP · RAR [^<]+/,'支持 ZIP、TAR 等格式，具体取决于本机系统支持')
      .replace(/<div class="tools-note hidden"[\s\S]*?<div class="tools-grid">/,'<div class="tools-grid">'))
    .replace('<!-- dialogs -->', fragment('<div class="modal-layer hidden" id="confirmModal"', 'id="toast" role="status" aria-live="polite"></div>'));
  if (/view-vault|fillOverlay|src="app.js"/.test(html)) throw new Error('桌面资源包含未启用的原型模块');
  await writeFile(page,html);
}

async function main() {
  const versionData = JSON.parse(await readFile(path.join(root, 'version.json'), 'utf8'));
  if (!versionData.name || !/^\d+\.\d+\.\d+$/.test(versionData.version || '')) {
    throw new Error('version.json 缺少 name 或合法的 version（x.y.z）');
  }

  await rm(dist, { recursive: true, force: true });
  await mkdir(dist, { recursive: true });

  for (const file of FILES) {
    await copyFile(path.join(root, file), path.join(dist, file));
  }
  for (const dir of DIRS) {
    await copyDir(path.join(root, dir), path.join(dist, dir));
  }

  await buildDesktop();
  const built = {
    ...versionData,
    build: {
      commit: process.env.GITHUB_SHA || 'local',
      ref: process.env.GITHUB_REF_NAME || '',
      runId: process.env.GITHUB_RUN_ID || '',
      builtAt: new Date().toISOString()
    }
  };
  await writeFile(path.join(dist, 'version.json'), `${JSON.stringify(built, null, 2)}\n`, 'utf8');

  const size = await dirSize(dist);
  console.log(`ClipNest v${versionData.version} → dist/`);
  console.log(`files: ${FILES.length} + ${DIRS.join(', ')}  size: ${(size / 1024).toFixed(1)} KB`);
}

main().catch((error) => {
  console.error('build failed:', error.message);
  process.exit(1);
});
