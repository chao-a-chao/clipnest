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
