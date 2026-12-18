#!/usr/bin/env node
/* ClipNest 静态检查：版本一致性、页面引用的本地资源是否存在、关键资源是否齐全。
 * 用法：node scripts/check.mjs */
import { readFile, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];
const ok = (msg) => console.log(`  ok  ${msg}`);
const fail = (msg) => { problems.push(msg); console.log(`  FAIL ${msg}`); };

async function exists(rel) {
  try { await access(path.join(root, rel)); return true; } catch { return false; }
}

async function main() {
  console.log('ClipNest checks');

  // 1. JSON files parse
  for (const file of ['version.json', 'manifest.webmanifest', 'fill-recipe.schema.json', 'fill-recipes.example.json']) {
    try {
      JSON.parse(await readFile(path.join(root, file), 'utf8'));
      ok(`${file} is valid JSON`);
    } catch (error) { fail(`${file}: ${error.message}`); }
  }

  // 2. version consistency
  const versionData = JSON.parse(await readFile(path.join(root, 'version.json'), 'utf8'));
  const version = versionData.version;
  const config = await readFile(path.join(root, 'config.js'), 'utf8');
  const cfgVersion = (config.match(/version:\s*['"]([^'"]+)['"]/) || [])[1];
  if (cfgVersion === version) ok(`config.js version matches version.json (${version})`);
  else fail(`config.js version (${cfgVersion}) !== version.json (${version})`);

  const assets = versionData.assets || {};
  for (const key of ['dmg', 'macos', 'web', 'icon']) {
    const name = assets[key];
    if (!name) fail(`version.json assets.${key} is missing`);
    else if (!name.includes(version)) fail(`version.json assets.${key} (${name}) does not match version ${version}`);
  }
  if (['dmg', 'macos', 'web', 'icon'].every((key) => (assets[key] || '').includes(version))) {
    ok(`version.json asset names match ${version}`);
  }

  for (const page of ['index.html', 'home.html']) {
    const html = await readFile(path.join(root, page), 'utf8');
    const fallback = (html.match(/0\.\d+\.\d+/) || [])[0];
    if (!html.includes(`v${version}`)) fail(`${page} does not mention v${version}`);
    else ok(`${page} mentions v${version}`);
  }

  // 3. local href/src references exist
  for (const page of ['index.html', 'home.html', 'design-spec.html']) {
    const html = await readFile(path.join(root, page), 'utf8');
    const refs = new Set();
    for (const m of html.matchAll(/(?:href|src)="([^"#][^"]*)"/g)) {
      const ref = m[1];
      if (/^(https?:|mailto:|data:|javascript:)/.test(ref)) continue;
      refs.add(ref.split('?')[0].split('#')[0]);
    }
    let missing = 0;
    for (const ref of refs) {
      if (!(await exists(ref))) { fail(`${page} → missing ${ref}`); missing += 1; }
    }
    if (!missing) ok(`${page}: ${refs.size} local references resolved`);
  }

  // 4. required release assets
  const required = [
    'assets/icon.svg', 'assets/icon.icns', 'assets/icon-1024.png', 'assets/icon-512.png',
    'assets/icon-256.png', 'assets/icon-192.png', 'assets/icon-maskable-512.png',
    'assets/apple-touch-icon.png', 'assets/favicon-32.png', 'assets/donate-wechat.jpg',
    'config.js', 'release.js', 'tools.js', 'version.json', 'manifest.webmanifest',
    'macos/Sources/main.swift', 'macos/Sources/ArchiveTools.swift', 'macos/Info.plist', 'macos/scripts/build-macos.sh',
    '.github/workflows/ci.yml', '.github/workflows/pages.yml', '.github/workflows/release.yml',
    'scripts/build.mjs'
  ];
  let missingAssets = 0;
  for (const file of required) {
    if (!(await exists(file))) { fail(`required file missing: ${file}`); missingAssets += 1; }
  }
  if (!missingAssets) ok(`required files present (${required.length})`);

  if (problems.length) {
    console.error(`\n${problems.length} problem(s) found`);
    process.exit(1);
  }
  console.log('\nall checks passed');
}

main().catch((error) => { console.error(error); process.exit(1); });
